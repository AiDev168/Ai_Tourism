"""Bounded provider adapters. Inventory discovery is separate from inference."""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import logging
import math
import socket
import time
from dataclasses import dataclass
from typing import Literal
from urllib.parse import urlsplit, urlunsplit

import httpx
import httpcore
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StrictStr, field_validator

from app.modules.integrations.ai_gateway import AiCapabilityUnavailable
from app.modules.integrations.chat_adapter import (
    ChatReply,
    ChatRequest,
    InvalidChatContract,
    _gap_fill_request_context,
    _gap_fill_response_format,
    _gap_fill_system_prompt,
    _gap_fill_token_budget,
    _parse_gap_fill_output,
    _lm_studio_chat_response_format,
    _lm_studio_itinerary_response_format,
    _parse_provider_content,
    _provisional_itinerary_system_prompt,
    _reviewed_itinerary_profile,
)

CAPABILITIES = frozenset({"chat", "vision", "embedding", "reranking"})
TEST_MAX_OUTPUT_TOKENS = 64
_MAX_RESPONSE_BYTES = 65_536
_APPROVED_REMOTE_PROVIDER_HOSTS = frozenset({"api.gapgpt.app", "llm.hinaa.ir"})
logger = logging.getLogger("ai_tourism.provider_admin.transport")
_TEST_PNG = base64.b64encode(
    bytes.fromhex(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
        "0000000b49444154789c636000020000050001a5f645400000000049454e44ae426082"
    )
).decode("ascii")
_TEST_IMAGE_URL = f"data:image/png;base64,{_TEST_PNG}"


class ProviderConfigurationError(ValueError):
    pass


class ProviderTransportError(RuntimeError):
    pass


class ProviderCompletionTruncated(ProviderTransportError):
    """An upstream token limit ended an otherwise valid chat response."""


class ProviderAuthenticationError(ProviderTransportError):
    pass


class ProviderCapabilityUnsupported(ProviderTransportError):
    pass


@dataclass(frozen=True, slots=True)
class ChatProviderConfig:
    provider_kind: str
    base_url: str
    model_id: str
    api_key: SecretStr | None = None
    timeout_seconds: int = 30
    max_tokens: int = 800
    capability: str = "chat"


_TRAVELER_CHAT_SYSTEM_PROMPT = """
You are Rahgard's structured travel-intake assistant. Read the LATEST user message carefully and return the required JSON object.
Use only facts explicitly stated in that latest message. Conversation history and reviewed profile are context only; never copy an old value as if it were stated now. Never invent dates, locations, duration, currency, preferences, or safety facts. Use null for every absent or uncertain field and an empty array for ambiguous_requirements unless the current wording genuinely supports multiple explicit locations.

For every non-null requirement, requirement_evidence for the same key MUST contain the exact shortest source phrase copied from the current message. Do not translate, normalize, paraphrase, or combine separate spans. If you cannot quote a phrase exactly, return null for that requirement. `reply` and `clarification` must use the requested locale.

Field meanings:
- origin is where the traveler starts; destination is where they intend to visit. In Persian/Arabic/English route wording equivalent to "from X ... go/travel to Y", use X as origin and Y as destination, even if the destination follows a future-tense verb.
- duration_days is length of stay. A phrase such as "for five days" / "برای پنج روز" is duration.
- relative_start_date is departure timing as an integer offset from the supplied traveler-local reference date: امروز=0, فردا=1, پس‌فردا/پس فردا=2, سه روز دیگر/دیگه=3. English equivalents are today=0, tomorrow=1, day after tomorrow=2, three days from now=3. In particular, «از پس‌فردا» means offset 2. Quote only the relative departure phrase. Never interpret this as duration or an end date.
- traveler_count is the explicit number of people traveling, not a nearby budget or duration number.
- budget_text is the exact phrase that states an amount and scale. Currency may be omitted; do not infer it. Persian number words/digits are valid.
- interest, soft_preference, hard_constraint, accessibility, travel_difficulty, weather_preference, and local_cuisine are separate categories. Preserve safety/access needs and prohibitions as hard constraints, never soft preferences. Each non-null value must be supported by its own exact phrase. For `interest`, preserve every explicitly requested interest in the same exact source span, including conjunctions; e.g. «جاهای تاریخی و باغ‌ها» must not be shortened to only «جاهای تاریخی».
- travel_start and travel_end are a pair of explicit Gregorian ISO dates only. Do not convert Jalali dates or infer an end date from duration.

Preserve all explicit facts in the message, including facts embedded in conversational or informal phrasing. If a correction is stated in the latest message, extract the corrected value and quote the correction phrase. Ask a concise clarification only for genuinely missing or ambiguous information. Any itinerary must contain only proposed stop names, use role=model_proposed, and be marked provisional_unverified; never claim hours, prices, accessibility, routes, or other unverified facts.

Output shape is mandatory: return a single JSON object with exactly these top-level keys: reply, requirements, requirement_evidence, ambiguous_requirements, clarification. Put every extracted value inside requirements and the matching exact quote inside requirement_evidence. Do not put fields such as origin, destination, duration_days, or itinerary at the top level. Example shape (all nulls mean unknown): {"reply":"...","requirements":{"origin":null,"destination":null,"duration_days":null,"traveler_count":null,"budget_text":null,"interest":null,"soft_preference":null,"relative_start_date":null,"travel_start":null,"travel_end":null,"hard_constraint":null,"accessibility":null,"travel_difficulty":null,"weather_preference":null,"local_cuisine":null},"requirement_evidence":{},"ambiguous_requirements":{},"clarification":null}. Replace null only with a value explicitly supported by the current message and its exact evidence quote.
""".strip()

class EmbeddingRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    input: StrictStr = Field(min_length=1, max_length=8192)


class EmbeddingResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    embedding: tuple[float, ...] = Field(min_length=1, max_length=8192)

    @field_validator("embedding")
    @classmethod
    def finite(cls, value):
        if any(not math.isfinite(item) for item in value):
            raise ValueError("Embedding must be finite")
        return value


class VisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    prompt: StrictStr = Field(min_length=1, max_length=2000)
    image_data_url: StrictStr = Field(min_length=32, max_length=2_800_000)

    @field_validator("image_data_url")
    @classmethod
    def bounded_png(cls, value: str) -> str:
        prefix = "data:image/png;base64,"
        if not value.startswith(prefix):
            raise ValueError("Only PNG data URLs are supported")
        try:
            decoded = base64.b64decode(value[len(prefix) :], validate=True)
        except (ValueError, TypeError):
            raise ValueError("Invalid image data") from None
        if not 8 <= len(decoded) <= 2_000_000:
            raise ValueError("Image size is outside supported bounds")
        return value


class VisionResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    text: StrictStr = Field(min_length=1, max_length=4000)


class RerankingRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    query: StrictStr = Field(min_length=1, max_length=2000)
    documents: tuple[StrictStr, ...] = Field(min_length=1, max_length=50)

    @field_validator("documents")
    @classmethod
    def bounded_docs(cls, value):
        if any(not text.strip() or len(text) > 4000 for text in value):
            raise ValueError("Reranking documents are outside bounds")
        return value


class RerankingResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    scores: tuple[float, ...] = Field(min_length=1, max_length=50)

    @field_validator("scores")
    @classmethod
    def finite(cls, value):
        if any(not math.isfinite(item) for item in value):
            raise ValueError("Reranking scores must be finite")
        return value


class ModelEntry(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str = Field(min_length=1, max_length=160)


class ModelList(BaseModel):
    model_config = ConfigDict(extra="ignore")
    data: list[ModelEntry] = Field(max_length=200)


async def _read_bounded(response: httpx.Response) -> bytes:
    output = bytearray()
    async for chunk in response.aiter_bytes():
        output.extend(chunk)
        if len(output) > _MAX_RESPONSE_BYTES:
            raise ProviderTransportError("Provider response was too large")
    return bytes(output)


def validate_provider_base_config(
    provider_kind: str, base_url: str, api_key: SecretStr | None
) -> str:
    """Validate the current approved origins without requiring a Chat binding."""
    parsed = urlsplit(base_url)
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ProviderConfigurationError("Provider URL is not allowed")
    if provider_kind == "lm_studio":
        if parsed.scheme != "http" or not parsed.hostname or parsed.port is None:
            raise ProviderConfigurationError(
                "LM Studio must use a numeric loopback URL and explicit port"
            )
        try:
            if not ipaddress.ip_address(parsed.hostname).is_loopback:
                raise ProviderConfigurationError("LM Studio URL must be numeric loopback")
        except ValueError:
            raise ProviderConfigurationError("LM Studio URL must be numeric loopback") from None
        if parsed.path.rstrip("/") not in {"", "/v1"}:
            raise ProviderConfigurationError("LM Studio base path is unsupported")
    elif provider_kind == "openai_compatible":
        # OpenAI compatibility is not permission to address arbitrary hosts.
        # These are the only owner-approved remote HTTPS origins; the request
        # transport independently resolves and pins the selected host.
        hostname = (parsed.hostname or "").lower().rstrip(".")
        if (
            parsed.scheme != "https"
            or hostname not in _APPROVED_REMOTE_PROVIDER_HOSTS
            or parsed.port not in (None, 443)
            or parsed.path.rstrip("/") != "/v1"
        ):
            raise ProviderConfigurationError("Remote provider URL is not approved")
        if api_key is None or not api_key.get_secret_value().strip():
            raise ProviderConfigurationError("Remote provider API key is required")
    else:
        raise ProviderConfigurationError("Provider type is unsupported")
    if provider_kind == "openai_compatible":
        return f"https://{hostname}/v1"
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path.rstrip("/"), "", ""))


def validate_chat_config(config: ChatProviderConfig) -> str:
    if not 1 <= config.timeout_seconds <= 60 or not 1 <= config.max_tokens <= 4096:
        raise ProviderConfigurationError("Provider limits are outside supported bounds")
    if (
        not config.model_id
        or len(config.model_id) > 160
        or any(ord(char) < 32 or ord(char) == 127 for char in config.model_id)
    ):
        raise ProviderConfigurationError("Model identifier is invalid")
    if config.capability not in CAPABILITIES:
        raise ProviderConfigurationError("Capability is unsupported")
    return validate_provider_base_config(config.provider_kind, config.base_url, config.api_key)


def _resolve_approved_public_addresses(host: str) -> tuple[str, ...]:
    normalized_host = host.lower().rstrip(".")
    if normalized_host not in _APPROVED_REMOTE_PROVIDER_HOSTS:
        raise ProviderConfigurationError("Provider endpoint resolution is not allowed")
    try:
        addresses = {
            ipaddress.ip_address(item[4][0])
            for item in socket.getaddrinfo(normalized_host, 443, type=socket.SOCK_STREAM)
        }
    except OSError:
        raise ProviderTransportError("Provider is unavailable") from None
    if not addresses or any(not address.is_global for address in addresses):
        raise ProviderConfigurationError("Provider endpoint resolution is not allowed")
    return tuple(sorted(str(address) for address in addresses))


class _PinnedProviderBackend(httpcore.AnyIOBackend):
    """Pin TCP to the validated IP while retaining hostname TLS verification."""

    def __init__(self, hostname: str, addresses: tuple[str, ...]):
        super().__init__()
        if hostname not in _APPROVED_REMOTE_PROVIDER_HOSTS or not addresses:
            raise ProviderConfigurationError("Provider endpoint resolution is not allowed")
        self._hostname = hostname
        self._address = addresses[0]

    def pinned_host(self, host: str, port: int) -> str:
        return (
            self._address if host.lower().rstrip(".") == self._hostname and port == 443 else host
        )

    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        return await super().connect_tcp(
            self.pinned_host(host, port), port, timeout, local_address, socket_options
        )


def _pinned_provider_transport(
    hostname: str, addresses: tuple[str, ...]
) -> httpx.AsyncHTTPTransport:
    # HTTPX has no public resolver hook. Build its standard httpcore pool with
    # a pinned backend; TLS still verifies the original request hostname.
    transport = httpx.AsyncHTTPTransport(trust_env=False, retries=0)
    transport._pool = httpcore.AsyncConnectionPool(
        ssl_context=httpx.create_ssl_context(verify=True),
        network_backend=_PinnedProviderBackend(hostname, addresses),
        retries=0,
    )
    return transport


class OpenAiCompatibleProviderAdapter:
    def __init__(
        self, config: ChatProviderConfig, *, transport: httpx.AsyncBaseTransport | None = None
    ):
        self.config = config
        self.base_url = validate_chat_config(config)
        self.transport = transport

    async def discover_models(self) -> tuple[str, ...]:
        status, content = await self._request("GET", f"{self.base_url}/models")
        if status in {401, 403}:
            raise ProviderAuthenticationError("Provider authentication was rejected")
        if status != 200:
            raise ProviderTransportError("Provider is unavailable")
        try:
            payload = ModelList.model_validate(json.loads(content))
            return tuple(dict.fromkeys(item.id for item in payload.data))
        except Exception:
            raise ProviderTransportError("Provider returned invalid model inventory") from None

    def capability_support(self) -> dict[str, str]:
        if self.config.provider_kind == "lm_studio":
            # Official LM Studio OpenAI compatibility docs cover these API
            # surfaces; inference tests still determine model-specific support.
            return {
                "chat": "supported",
                "vision": "supported",
                "embedding": "supported",
                "reranking": "unknown",
            }
        return {cap: "unknown" for cap in sorted(CAPABILITIES)}

    async def test_connection(self) -> dict[str, str | int | bool]:
        """Backward-compatible non-generative model-list test for Chat."""
        started = time.perf_counter()
        models = await self.discover_models()
        return {
            "ok": self.config.model_id in models,
            "model_available": self.config.model_id in models,
            "latency_ms": round((time.perf_counter() - started) * 1000),
            "capability": "chat",
        }

    async def test_capability(
        self,
        capability: str,
        model_id: str,
        *,
        test_kind: Literal["discovery", "inference"],
        max_output_tokens: int = 32,
    ) -> dict[str, str | int | bool]:
        if capability not in CAPABILITIES:
            raise ProviderCapabilityUnsupported("Capability is unsupported")
        if model_id != self.config.model_id:
            raise ProviderConfigurationError("Test model differs from selected revision")
        if (
            type(max_output_tokens) is not int
            or not 1 <= max_output_tokens <= TEST_MAX_OUTPUT_TOKENS
        ):
            raise ProviderConfigurationError("Inference test token bound is invalid")
        started = time.perf_counter()
        models = await self.discover_models()
        selected = model_id in models
        result: dict[str, str | int | bool] = {
            "success": False,
            "status": "model_not_found" if not selected else "models_catalog_reachable",
            "latency_ms": round((time.perf_counter() - started) * 1000),
            "capability": capability,
            "model_id": model_id,
            "test_kind": test_kind,
            "models_catalog_reachable": True,
            "model_selected": selected,
            "capability_verified": False,
            "actual_inference_passed": False,
        }
        if not selected:
            return result
        if test_kind == "discovery":
            if self.capability_support()[capability] == "unsupported":
                result["status"] = "unsupported"
            return result
        await self._run_fixed_inference(capability, max_output_tokens)
        result.update(
            {
                "success": True,
                "status": "inference_passed",
                "latency_ms": round((time.perf_counter() - started) * 1000),
                "capability_verified": True,
                "actual_inference_passed": True,
            }
        )
        return result

    async def invoke(
        self, request: ChatRequest | VisionRequest | EmbeddingRequest | RerankingRequest
    ):
        cap = self.config.capability
        if cap == "chat" and isinstance(request, ChatRequest):
            return await self._invoke_chat(request)
        if cap == "vision" and isinstance(request, VisionRequest):
            return await self._invoke_vision(request)
        if cap == "embedding" and isinstance(request, EmbeddingRequest):
            return await self._invoke_embedding(request)
        if cap == "reranking" and isinstance(request, RerankingRequest):
            return await self._invoke_reranking(request)
        raise AiCapabilityUnavailable()

    async def _invoke_chat(self, request: ChatRequest) -> ChatReply:
        itinerary_days = request.provisional_itinerary_days
        gap_days = request.gap_fill_days
        system_prompt = (
            _gap_fill_system_prompt() if gap_days is not None else
            _provisional_itinerary_system_prompt(itinerary_days)
            if itinerary_days is not None
            else f"{_TRAVELER_CHAT_SYSTEM_PROMPT}\nRequested locale: {request.locale}."
        )
        messages = [{"role": "system", "content": system_prompt}]
        if itinerary_days is None and gap_days is None:
            messages.extend({"role": item.role, "content": item.content} for item in request.history)
        if gap_days is not None:
            messages.append({"role": "user", "content": json.dumps(
                _gap_fill_request_context(request), ensure_ascii=False,
            )})
        elif itinerary_days is None:
            context = {
                "traveler_timezone": request.traveler_timezone,
                "traveler_reference_date": (
                    request.traveler_reference_date.isoformat() if request.traveler_reference_date else None
                ),
                "reviewed_profile": request.reviewed_profile,
            }
            messages.append({"role": "system", "content": "Context only: " + json.dumps(context, ensure_ascii=False)})
            messages.append({"role": "user", "content": request.text})
        else:
            messages.append({
                "role": "user",
                "content": json.dumps({
                    "locale": request.locale,
                    "requested_day_count": itinerary_days,
                    "confirmed_profile": _reviewed_itinerary_profile(request),
                    "traveler_timezone": request.traveler_timezone,
                    "traveler_reference_date": (
                        request.traveler_reference_date.isoformat()
                        if request.traveler_reference_date else None
                    ),
                }, ensure_ascii=False),
            })
        base_token_budget = min(self.config.max_tokens, 4096)
        if gap_days is not None:
            base_token_budget = _gap_fill_token_budget(gap_days, base_token_budget)
        elif itinerary_days is not None:
            # A short-chat token budget is insufficient for a strict day list.
            # Keep generation bounded and leave ordinary turns unchanged.
            base_token_budget = min(4096, max(base_token_budget, 1800, 260 + 180 * itinerary_days))
        body: dict[str, object] = {
            "model": self.config.model_id,
            "max_tokens": base_token_budget,
            "temperature": 0,
            "messages": messages,
            "stream": False,
        }
        # LM Studio and the explicitly approved Hinaa vLLM endpoint support the
        # OpenAI JSON Schema response format. GapGPT retains its existing
        # prompt-only contract until its structured-output behavior is verified.
        structured_schema_supported = (
            self.config.provider_kind == "lm_studio"
            or (
                self.config.provider_kind == "openai_compatible"
                and urlsplit(self.base_url).hostname == "llm.hinaa.ir"
            )
        )
        if structured_schema_supported:
            body["response_format"] = (
                _gap_fill_response_format(gap_days) if gap_days is not None else
                _lm_studio_itinerary_response_format(request.provisional_itinerary_days)
                if request.provisional_itinerary_days is not None
                else _lm_studio_chat_response_format()
            )
        stage = "request"
        try:
            attempts = 2
            for attempt in range(attempts):
                attempt_body = dict(body)
                if attempt:
                    if gap_days is not None:
                        attempt_body["max_tokens"] = min(4096, max(2400, int(body["max_tokens"]) * 2))
                        repair_instruction = (
                            "Regenerate the complete gap-fill JSON: every requested empty day in order, "
                            "zero to two distinct alternatives, exactly the specified fields. "
                            "Do not invent sources, operational facts or filler suggestions."
                        )
                    elif itinerary_days is not None:
                        attempt_body["max_tokens"] = min(4096, max(2400, int(body["max_tokens"]) * 2))
                        repair_instruction = (
                            "Regenerate the complete itinerary as one JSON object. The previous "
                            "response failed the exact schema: include every day in order, one "
                            "non-empty model_proposed stop per day, no extra keys, and no factual claims."
                        )
                    else:
                        repair_instruction = (
                            "Regenerate a complete response matching the required JSON schema. "
                            "For each non-null requirement include exact evidence copied from the current "
                            "traveler message; omit unsupported values and do not invent facts."
                        )
                    attempt_body["messages"] = [*messages, {"role": "system", "content": repair_instruction}]
                    logger.info("provider.chat.structured_regeneration attempt=2 itinerary=%s", itinerary_days is not None)
                stage = "provider_response_validation"
                response_body = await self._post_json("/chat/completions", attempt_body)
                stage = "traveler_reply_validation"
                try:
                    content = self._chat_text(response_body)
                except ProviderCompletionTruncated:
                    if (itinerary_days is not None or gap_days is not None) and attempt == 0:
                        continue
                    raise
                try:
                    if gap_days is not None:
                        return ChatReply(reply="Gap-fill suggestions prepared for review.",
                                         gap_fill_suggestions=_parse_gap_fill_output(content, gap_days))
                    return _parse_provider_content(
                        content,
                        locale=request.locale,
                        expected_itinerary_days=itinerary_days,
                    )
                except InvalidChatContract:
                    if attempt == 0:
                        continue
                    raise
            raise AiCapabilityUnavailable()
        except Exception as error:
            logger.warning(
                "provider.chat_unavailable provider_kind=%s stage=%s error_type=%s",
                self.config.provider_kind, stage, type(error).__name__,
            )
            raise AiCapabilityUnavailable() from None

    async def _invoke_vision(self, request: VisionRequest) -> VisionResponse:
        validated = VisionRequest.model_validate(request)
        body = await self._post_json(
            "/chat/completions",
            {
                "model": self.config.model_id,
                "max_tokens": self.config.max_tokens,
                "stream": False,
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {"type": "text", "text": validated.prompt},
                            {"type": "image_url", "image_url": {"url": validated.image_data_url}},
                        ],
                    }
                ],
            },
        )
        return VisionResponse(text=self._chat_text(body))

    async def _invoke_embedding(self, request: EmbeddingRequest) -> EmbeddingResponse:
        validated = EmbeddingRequest.model_validate(request)
        body = await self._post_json(
            "/embeddings",
            {
                "model": self.config.model_id,
                "input": validated.input,
            },
        )
        try:
            data = body["data"]
            if not isinstance(data, list) or len(data) != 1:
                raise ValueError
            return EmbeddingResponse(embedding=tuple(data[0]["embedding"]))
        except Exception:
            raise ProviderTransportError("Provider embedding response was invalid") from None

    async def _invoke_reranking(self, request: RerankingRequest) -> RerankingResponse:
        validated = RerankingRequest.model_validate(request)
        body = await self._post_json(
            "/rerank",
            {
                "model": self.config.model_id,
                "query": validated.query,
                "documents": list(validated.documents),
            },
            capability_probe=True,
        )
        try:
            rows = body.get("results", body.get("data"))
            if not isinstance(rows, list) or len(rows) != len(validated.documents):
                raise ValueError
            scores: list[float | None] = [None] * len(rows)
            for row in rows:
                index = row["index"]
                score = row.get("relevance_score", row.get("score"))
                if (
                    type(index) is not int
                    or not 0 <= index < len(scores)
                    or scores[index] is not None
                ):
                    raise ValueError
                if type(score) not in (int, float) or not math.isfinite(score):
                    raise ValueError
                scores[index] = float(score)
            if any(score is None for score in scores):
                raise ValueError
            return RerankingResponse(scores=tuple(scores))
        except Exception:
            raise ProviderTransportError("Provider reranking response was invalid") from None

    async def _run_fixed_inference(self, capability: str, max_output_tokens: int) -> None:
        if capability == "chat":
            body = await self._post_json(
                "/chat/completions",
                {
                    "model": self.config.model_id,
                    "max_tokens": max_output_tokens,
                    "stream": False,
                    "messages": [{"role": "user", "content": "Reply with the word READY."}],
                },
                capability_probe=True,
            )
            self._chat_text(body)
            return
        if capability == "vision":
            body = await self._post_json(
                "/chat/completions",
                {
                    "model": self.config.model_id,
                    "max_tokens": max_output_tokens,
                    "stream": False,
                    "messages": [
                        {
                            "role": "user",
                            "content": [
                                {
                                    "type": "text",
                                    "text": "Describe this test image in one short phrase.",
                                },
                                {"type": "image_url", "image_url": {"url": _TEST_IMAGE_URL}},
                            ],
                        }
                    ],
                },
                capability_probe=True,
            )
            self._chat_text(body)
            return
        if capability == "embedding":
            body = await self._post_json(
                "/embeddings",
                {
                    "model": self.config.model_id,
                    "input": "Rahgard capability verification.",
                },
                capability_probe=True,
            )
            try:
                data = body["data"]
                if not isinstance(data, list) or len(data) != 1:
                    raise ValueError
                EmbeddingResponse(embedding=tuple(data[0]["embedding"]))
                return
            except Exception:
                raise ProviderTransportError("Provider embedding response was invalid") from None
        if capability == "reranking":
            await self._invoke_reranking(
                RerankingRequest(
                    query="Rahgard capability test",
                    documents=("test candidate one", "test candidate two"),
                )
            )
            return
        raise ProviderCapabilityUnsupported("Provider capability is unsupported")

    async def _post_json(self, path: str, payload: dict, *, capability_probe: bool = False) -> dict:
        status, raw = await self._request("POST", f"{self.base_url}{path}", json=payload)
        if status in {401, 403}:
            raise ProviderAuthenticationError("Provider authentication was rejected")
        if capability_probe and status in {404, 405, 415, 422, 501}:
            raise ProviderCapabilityUnsupported("Provider capability endpoint is unsupported")
        if capability_probe and status == 400:
            raise ProviderCapabilityUnsupported("Selected model rejected this capability")
        if status != 200:
            logger.warning(
                "provider.http_error provider_kind=%s status=%s capability_probe=%s",
                self.config.provider_kind, status, capability_probe,
            )
            raise ProviderTransportError("Provider is unavailable")
        try:
            value = json.loads(raw)
            if not isinstance(value, dict):
                raise ValueError
            return value
        except Exception:
            raise ProviderTransportError("Provider returned invalid JSON") from None

    async def _request(
        self, method: str, url: str, *, json: dict | None = None
    ) -> tuple[int, bytes]:
        transport = self.transport
        if self.config.provider_kind == "openai_compatible" and transport is None:
            hostname = urlsplit(self.base_url).hostname or ""
            addresses = await asyncio.to_thread(_resolve_approved_public_addresses, hostname)
            transport = _pinned_provider_transport(hostname, addresses)
        # A local model can take longer than a hosted endpoint while emitting
        # the strict structured intake contract. LM Studio URLs are validated
        # as numeric loopback only, and the provider profile itself is already
        # capped at 60 seconds; use that existing hard ceiling rather than
        # turning a normal local generation into a premature 503 at the
        # default 30-second profile timeout. Remote providers continue to use
        # their explicitly configured timeout unchanged.
        request_timeout = (
            60 if self.config.provider_kind == "lm_studio"
            else self.config.timeout_seconds
        )
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(request_timeout),
                follow_redirects=False,
                trust_env=False,
                transport=transport,
            ) as client:
                async with asyncio.timeout(request_timeout + 2):
                    async with client.stream(
                        method, url, headers=self._headers(), json=json
                    ) as response:
                        return response.status_code, await _read_bounded(response)
        except ProviderTransportError:
            raise
        except Exception as error:
            logger.warning(
                "provider.request_failed provider_kind=%s error_type=%s",
                self.config.provider_kind, type(error).__name__,
            )
            raise ProviderTransportError("Provider is unavailable") from None

    @staticmethod
    def _chat_text(body: dict) -> str:
        try:
            choices = body["choices"]
            if not isinstance(choices, list) or len(choices) != 1:
                raise ValueError
            choice = choices[0]
            # A token-limit finish may contain plausible partial text but can
            # never satisfy the structured contract. It can only trigger the
            # explicitly bounded itinerary regeneration at the call site.
            finish_reason = choice.get("finish_reason")
            if finish_reason == "length":
                raise ProviderCompletionTruncated("Provider completion was truncated")
            if finish_reason != "stop":
                raise ValueError
            text = choice["message"]["content"]
            # Structured itinerary replies can exceed the ordinary short-chat
            # size. Keep this aligned with the parser's 8 KiB contract.
            if not isinstance(text, str) or not 1 <= len(text) <= 8192:
                raise ValueError
            return text
        except ProviderCompletionTruncated:
            raise
        except Exception:
            raise ProviderTransportError("Provider inference response was invalid") from None

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if self.config.api_key is not None:
            headers["Authorization"] = f"Bearer {self.config.api_key.get_secret_value()}"
        return headers


class OpenAiCompatibleChatAdapter(OpenAiCompatibleProviderAdapter):
    """Backwards-compatible Chat adapter name used by the traveler runtime."""

    pass
