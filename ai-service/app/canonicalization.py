from __future__ import annotations

import re
from dataclasses import dataclass
from functools import lru_cache

from rapidfuzz import fuzz


@dataclass(frozen=True)
class CanonicalTerm:
    entity_type: str
    canonical_name: str
    aliases: tuple[str, ...] = ()


SEED_TAXONOMY: tuple[CanonicalTerm, ...] = (
    CanonicalTerm("EQUIPMENT_CLASS", "Pressure Relief Valve", ("prv", "psv", "pressure safety valve", "relief valve", "rupture disk")),
    CanonicalTerm("EQUIPMENT_CLASS", "Storage Tank", ("tank", "storage tank", "atmospheric storage tank")),
    CanonicalTerm("EQUIPMENT_CLASS", "Chemical Reactor", ("reactor", "cstr", "autoclave", "batch reactor")),
    CanonicalTerm("EQUIPMENT_CLASS", "Heat Exchanger", ("exchanger", "heat exchanger", "condenser")),
    CanonicalTerm("EQUIPMENT_CLASS", "Pipeline", ("pipeline", "piping", "pipe", "transfer line")),
    CanonicalTerm("EQUIPMENT_CLASS", "Dust Collector", ("dust collector", "baghouse", "cyclone collector")),
    CanonicalTerm("EQUIPMENT_CLASS", "Compressor", ("compressor",)),
    CanonicalTerm("EQUIPMENT_CLASS", "Pump", ("pump",)),
    CanonicalTerm("EQUIPMENT_CLASS", "Furnace / Boiler", ("boiler", "furnace", "fired heater")),
    CanonicalTerm("EQUIPMENT_CLASS", "Control Valve", ("control valve",)),
    CanonicalTerm("CHEMICAL", "Ammonia", ("ammonia", "anhydrous ammonia", "nh3")),
    CanonicalTerm("CHEMICAL", "Hydrogen", ("hydrogen", "h2")),
    CanonicalTerm("CHEMICAL", "Hydrofluoric Acid", ("hydrofluoric acid", "hf")),
    CanonicalTerm("CHEMICAL", "Ethylene Oxide", ("ethylene oxide", "eto")),
    CanonicalTerm("CHEMICAL", "Natural Gas / Methane", ("natural gas", "methane")),
    CanonicalTerm("CHEMICAL", "Propane / LPG", ("propane", "lpg")),
    CanonicalTerm("CHEMICAL", "Hydrogen Sulfide", ("hydrogen sulfide", "h2s")),
    CanonicalTerm("CHEMICAL", "Combustible Dust", ("combustible dust", "sugar dust", "grain dust", "metal dust", "polyethylene dust")),
    CanonicalTerm("CHEMICAL", "Chlorine", ("chlorine",)),
    CanonicalTerm("CHEMICAL", "Ammonium Nitrate", ("ammonium nitrate",)),
    CanonicalTerm("FAILURE_MECHANISM", "Overpressure", ("overpressure", "overpressurization", "vessel rupture")),
    CanonicalTerm("FAILURE_MECHANISM", "Thermal Runaway", ("thermal runaway", "runaway reaction", "exothermic runaway")),
    CanonicalTerm("FAILURE_MECHANISM", "Corrosion / Loss of Containment", ("corrosion", "external corrosion", "loss of containment")),
    CanonicalTerm("FAILURE_MECHANISM", "Vapor Cloud Explosion", ("vapor cloud explosion", "vce")),
    CanonicalTerm("FAILURE_MECHANISM", "Dust Deflagration", ("dust deflagration", "dust explosion")),
    CanonicalTerm("FAILURE_MECHANISM", "Mechanical Fatigue", ("mechanical fatigue", "fatigue crack")),
    CanonicalTerm("FAILURE_MECHANISM", "Pipe Rupture", ("pipe rupture", "pipeline rupture")),
    CanonicalTerm("FAILURE_MECHANISM", "Pool Fire / Jet Fire", ("pool fire", "jet fire")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Deferred Maintenance", ("deferred maintenance", "overdue maintenance", "skipped inspection", "delayed repair")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Inadequate Management of Change", ("inadequate management of change", "moc failure", "missing moc", "management of change")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Bypassed Safeguard / Interlock", ("bypassed safeguard", "bypassed interlock", "disabled interlock", "safeguard bypassed")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Inadequate Operating Procedure", ("inadequate operating procedure", "outdated procedure", "lack of written procedure")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Housekeeping Deficiency", ("housekeeping deficiency", "poor housekeeping", "dust accumulation")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Alarm Overload / Management Gap", ("alarm overload", "alarm management", "ignored alarm")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Inadequate Hazard Analysis", ("inadequate hazard analysis", "missing dha", "inadequate pha", "dust hazard analysis")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Training / Competency Gap", ("training gap", "competency gap", "inadequate training")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Corrosion Under Insulation", ("corrosion under insulation", "cui")),
    CanonicalTerm("CONTRIBUTING_FACTOR", "Valve Misalignment / Human Error", ("valve misalignment", "misaligned valve", "human error")),
    CanonicalTerm("BARRIER_TYPE", "Automatic Sprinkler / Deluge System", ("sprinkler system", "deluge system", "automatic sprinkler")),
    CanonicalTerm("BARRIER_TYPE", "Emergency Shutdown System", ("emergency shutdown", "esd", "sis", "safety instrumented system")),
    CanonicalTerm("BARRIER_TYPE", "Pressure Relief System", ("pressure relief system", "relief system")),
    CanonicalTerm("BARRIER_TYPE", "Gas / Flame Detection", ("gas detection", "flame detection", "gas detector")),
    CanonicalTerm("BARRIER_TYPE", "Explosion Venting / Suppression", ("explosion vent", "explosion venting", "deflagration venting")),
    CanonicalTerm("BARRIER_TYPE", "Mechanical Integrity Inspection", ("mechanical integrity", "ndt inspection", "thickness monitoring")),
    CanonicalTerm("BARRIER_TYPE", "Management of Change Review", ("moc review", "management of change review")),
    CanonicalTerm("BARRIER_TYPE", "Isolation / LOTO Barrier", ("lockout/tagout", "loto", "isolation barrier")),
    CanonicalTerm("PREVENTIVE_ACTION_TYPE", "Install / Upgrade Relief Capacity", ("upgrade relief", "install relief", "relief capacity")),
    CanonicalTerm("PREVENTIVE_ACTION_TYPE", "Restore Mechanical Integrity Program", ("restore mechanical integrity", "inspection interval", "mechanical integrity program")),
    CanonicalTerm("PREVENTIVE_ACTION_TYPE", "Enforce MOC Gate", ("enforce moc", "sign-off before bypass", "moc gate")),
    CanonicalTerm("PREVENTIVE_ACTION_TYPE", "Implement Dust Control & DHA", ("dust control", "conduct dha", "dust hazard analysis")),
    CanonicalTerm("PREVENTIVE_ACTION_TYPE", "Strengthen Alarm & Interlock Governance", ("alarm rationalization", "interlock governance", "audit bypass")),
)

_NORM_STRIP_RE = re.compile(r"[^a-z0-9/+\- ]+")
_WS_RE = re.compile(r"\s+")


def normalize_label(text: str) -> str:
    return _WS_RE.sub(" ", _NORM_STRIP_RE.sub(" ", text.lower())).strip()


@lru_cache(maxsize=8)
def _taxonomy_index(taxonomy: tuple[CanonicalTerm, ...]):
    by_type: dict[tuple[str, str], tuple[str, str]] = {}
    any_type: dict[str, tuple[str, str]] = {}
    compiled_terms: list[tuple[CanonicalTerm, re.Pattern[str]]] = []
    fuzzy_candidates: list[tuple[str, str, str]] = []

    for term in taxonomy:
        pair = (term.entity_type, term.canonical_name)
        keys = (term.canonical_name, *term.aliases)
        norm_keys: list[str] = []
        for k in keys:
            kn = normalize_label(k)
            if not kn:
                continue
            by_type.setdefault((term.entity_type, kn), pair)
            any_type.setdefault(kn, pair)
            fuzzy_candidates.append((kn, term.entity_type, term.canonical_name))
            if len(kn) >= 2:
                norm_keys.append(re.escape(kn))
        if norm_keys:
            joined = "|".join(sorted(norm_keys, key=len, reverse=True))
            compiled_terms.append((term, re.compile(rf"(?<![a-z0-9])(?:{joined})(?![a-z0-9])")))

    return by_type, any_type, tuple(compiled_terms), tuple(fuzzy_candidates)


def resolve_canonical_term(
    label: str,
    preferred_type: str | None = None,
    taxonomy: tuple[CanonicalTerm, ...] = SEED_TAXONOMY,
    fuzzy_threshold: float = 88.0,
) -> tuple[str, str] | None:
    norm = normalize_label(label)
    if not norm:
        return None

    tx = taxonomy if isinstance(taxonomy, tuple) else tuple(taxonomy)
    by_type, any_type, _, fuzzy_candidates = _taxonomy_index(tx)

    if preferred_type and (preferred_type, norm) in by_type:
        return by_type[(preferred_type, norm)]
    if norm in any_type:
        return any_type[norm]

    best: tuple[float, str, str] | None = None
    for cand_norm, etype, cname in fuzzy_candidates:
        score = fuzz.ratio(norm, cand_norm)
        if score >= fuzzy_threshold and (best is None or score > best[0]):
            best = (score, etype, cname)

    return (best[1], best[2]) if best else None


def find_terms_in_text(text: str, taxonomy: tuple[CanonicalTerm, ...] = SEED_TAXONOMY) -> list[CanonicalTerm]:
    norm = f" {normalize_label(text)} "
    tx = taxonomy if isinstance(taxonomy, tuple) else tuple(taxonomy)
    _, _, compiled_terms, _ = _taxonomy_index(tx)

    found: list[CanonicalTerm] = []
    seen: set[tuple[str, str]] = set()
    for term, pattern in compiled_terms:
        key = (term.entity_type, term.canonical_name)
        if key not in seen and pattern.search(norm):
            seen.add(key)
            found.append(term)
    return found
