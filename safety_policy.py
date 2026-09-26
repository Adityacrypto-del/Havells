"""
Safety / Policy Agent — the gatekeeper
----------------------------------------
This is intentionally NOT a machine-learned component. Every rule here is a
plain, provable if/else so it can be independently reviewed, unit-tested and
signed off by a protection/relay engineer without touching a single line of
ML code. This module can only narrow or reject a recommendation coming out
of the ML agents; it can never itself issue a control command, and it never
calls a model.

This is the single most important design decision in the whole system:
motor protection stays hardware/firmware-enforced and deterministic no
matter what any model upstream says. If this file's tests pass, the rest of
the system is free to use whatever ML it wants without touching safety.
"""
from __future__ import annotations
from dataclasses import dataclass, field

CONFIDENCE_FLOOR = 0.70          # below this, no operating recommendation is allowed
QUALITY_FLOOR = 0.60             # below this, signals are considered untrustworthy
SEVERITY_ESCALATION = {"low": "monitor", "medium": "schedule_inspection", "high": "immediate_inspection"}


@dataclass
class SafetyVerdict:
    allowed: bool
    action: str                       # "fallback_protection" | "monitor" | "schedule_inspection" | "immediate_inspection"
    reasons: list[str] = field(default_factory=list)


def evaluate(
    relay_ok: bool,
    drive_fault: bool,
    comms_ok: bool,
    within_oem_limits: bool,
    signal_quality_score: float,
    model_confidence: float,
    severity: str,
    engineer_permission: bool = True,
) -> SafetyVerdict:
    reasons = []

    # Hard stops: any one of these forces fallback to existing hardware protection.
    if not relay_ok:
        reasons.append("relay_not_healthy")
    if drive_fault:
        reasons.append("drive_fault_active")
    if not comms_ok:
        reasons.append("comms_loss")
    if not within_oem_limits:
        reasons.append("oem_limit_breach")

    if reasons:
        return SafetyVerdict(allowed=False, action="fallback_protection", reasons=reasons)

    # Soft stops: low-quality signal or low-confidence diagnosis -> reject the
    # recommendation and ask for a manual inspection instead of guessing.
    if signal_quality_score < QUALITY_FLOOR:
        return SafetyVerdict(allowed=False, action="fallback_protection", reasons=["signal_quality_below_floor"])
    if model_confidence < CONFIDENCE_FLOOR:
        return SafetyVerdict(allowed=True, action="schedule_inspection",
                              reasons=["confidence_below_floor_defaulting_to_manual_inspection"])
    if not engineer_permission:
        return SafetyVerdict(allowed=False, action="fallback_protection", reasons=["no_engineer_permission_on_file"])

    action = SEVERITY_ESCALATION.get(severity, "monitor")
    return SafetyVerdict(allowed=True, action=action, reasons=["passed_all_gates"])
