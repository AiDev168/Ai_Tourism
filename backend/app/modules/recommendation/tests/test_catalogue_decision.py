from datetime import UTC, datetime

import pytest

from app.core.config import Settings
from app.modules.catalog.repository import CatalogueUnavailableError
from app.modules.catalog.schemas import ProductionDestinationItem
from app.modules.recommendation.catalogue_decision import CataloguePlanner
from app.modules.recommendation.contracts import EvidenceSource


def item(destination_id='1', *, name='Shiraz', city='Shiraz', kind='heritage_site'):
    return ProductionDestinationItem(
        destination_id=destination_id,
        destination_key=f'place-{destination_id}',
        canonical_name=name,
        localized_names={'fa-IR': 'شیراز', 'en-US': name, 'ar': None},
        aliases=[], destination_type=kind, province_name='Fars', city_name=city,
    )


def source(destination_id=1):
    return EvidenceSource(
        destination_id=destination_id, source_id=destination_id,
        source_name='Official source', source_url='https://example.test/source',
        source_role='official_reference', retrieved_at=datetime.now(UTC),
    )


def trip(destination='Shiraz', **extra):
    profile = {
        'confirmation_source': 'traveler_reviewed',
        'destinations': [destination],
        'duration_days': 3,
        'destination_ids': [],
        'requirement_consent': {
            'contract_version': 'recommendation-consent-v1',
            'profile_version': 2,
            'field_decisions': {},
            'advisory_acknowledged_fields': [],
        },
    }
    profile.update(extra)
    return {'version': 2, 'locale': 'en-US', 'destination_ids': [],
            'confirmed_requirements': profile}


def planner(candidates=(), evidence=None):
    settings = Settings(_env_file=None, database_password='test')
    evidence = evidence or {}

    def load(_settings):
        return list(candidates), evidence, {}

    return CataloguePlanner(settings, bundle_loader=load)


def test_nonempty_unrelated_catalogue_is_checked_empty_not_false_destination_match():
    result = planner([item(name='Yazd', city='Yazd')]).decide(trip('Shiraz'))
    assert result.catalogue_count == 1
    assert result.kind == 'empty'
    assert result.outcome.reason_code == 'no_relevant_published_destination'


@pytest.mark.parametrize('candidate', [
    item(name='Shiraz', city='Other'),
    item(name='Historical Site', city='Shiraz'),
])
def test_exact_published_identity_or_area_match_requires_resolution(candidate):
    result = planner([candidate]).decide(trip('Shiraz'))
    assert result.kind == 'needs_confirmation'
    assert result.outcome.reason_code == 'destination_identity_unresolved'


def test_successfully_empty_catalogue_allows_explicit_unverified_fallback():
    result = planner([]).decide(trip('Unpublished elsewhere'))
    assert result.kind == 'empty'
    assert result.outcome.reason_code == 'catalogue_empty'


def test_hard_requirement_is_not_waived_by_unrelated_catalogue():
    result = planner([item(name='Yazd', city='Yazd')]).decide(
        trip('Shiraz', accessibility=['step_free access']),
    )
    assert result.kind == 'needs_confirmation'
    assert result.outcome.reason_code != 'no_relevant_published_destination'


def test_selected_currently_published_identity_uses_existing_grounded_recommendation():
    candidate = item(name='Shiraz', city='Shiraz')
    profile = trip('Shiraz')
    profile['destination_ids'] = ['1']
    profile['confirmed_requirements']['destination_ids'] = ['1']
    result = planner([candidate], {'1': [source()]}).decide(profile)
    assert result.kind == 'available'
    assert [row.destination_id for row in result.outcome.items] == ['1']


def test_catalogue_unavailable_is_not_misclassified_as_empty():
    value = planner([])

    def unavailable(_settings):
        raise CatalogueUnavailableError

    value.bundle_loader = unavailable
    with pytest.raises(CatalogueUnavailableError):
        value.decide(trip('Shiraz'))
