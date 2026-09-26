"""
Orchestrator Agent
------------------
The only agent allowed to call the others in sequence and assemble the
final Motor Decision Contract. It never calls the Safety/Policy Agent's
result "advisory" and then acts anyway -- the safety verdict is the last
word before anything reaches the Coordination/CMMS layer.

Design principle carried over from the source blueprint: the LLM layer
(local Gemma/Phi/Qwen via llama.cpp, see llm_copilot.py) is only invoked
AFTER the safety gate has already decided what is allowed. The LLM never
sees raw sensor streams and never invents a diagnosis -- it only turns an
already-computed, already-gated decision contract into human language.
"""
from __future__ import annotations
import time
import uuid
from dataclasses import dataclass, asdict

from data_quality import check_window
from feature_engineering import extract_feature_vector
from models.fault_classifier import GradientBoostedFaultClassifier
from models.anomaly_detector import combined_anomaly_verdict
from models.rul_model import estimate as estimate_rul
from safety_policy import evaluate as safety_evaluate


@dataclass
class MotorDecisionContract:
    motor_id: str
    timestamp: float
    health: int
    fault: str
    severity: str
    rul_hours: float | None
    maintenance_priority: float | None
    confidence: float
    action: str
    allowed: bool
    evidence: dict
    audit_id: str

    def to_dict(self) -> dict:
        return asdict(self)


class MotorOpsOrchestrator:
    def __init__(self, fault_classifier: GradientBoostedFaultClassifier, sample_rate: float = 20000):
        self.fault_classifier = fault_classifier
        self.sample_rate = sample_rate
        self.audit_log: list[dict] = []

    def run_cycle(
        self,
        motor_id: str,
        channels: dict,
        relay_ok: bool,
        drive_fault: bool,
        comms_ok: bool,
        within_oem_limits: bool,
        engineer_permission: bool = True,
        anomaly_scores: tuple[float, float] | None = None,
        has_run_to_failure_data: bool = False,
    ) -> MotorDecisionContract:

        # 1. Read + quality gate (runs per-channel, worst channel wins)
        quality_reports = {
            name: check_window(arr, self.sample_rate, is_slow_signal=(name == "temperature"))
            for name, arr in channels.items()
        }
        worst_quality = min(r.quality_score for r in quality_reports.values())

        # 2. Diagnose
        features = extract_feature_vector(channels, self.sample_rate)
        fault_proba = self.fault_classifier.predict_proba([features])
        fault = max(fault_proba, key=fault_proba.get)
        model_confidence = fault_proba[fault]

        if anomaly_scores:
            anomaly = combined_anomaly_verdict(*anomaly_scores)
            if anomaly["novel_anomaly"] and fault == "healthy":
                fault, model_confidence = "unclassified_anomaly", anomaly["agreement"]
        else:
            anomaly = None

        severity = _severity_from_confidence(fault, model_confidence)
        health = int(round(100 * (1 - model_confidence if fault != "healthy" else model_confidence)))

        rul = estimate_rul(
            has_run_to_failure_data=has_run_to_failure_data,
            sequence_model=None,
            sequence=None,
            severity={"low": 0.3, "medium": 0.6, "high": 0.9}.get(severity, 0.3),
            confidence=model_confidence,
            trend_slope=0.0,
        )

        # 3. Protect — deterministic gate, last word before anything is coordinated
        verdict = safety_evaluate(
            relay_ok=relay_ok,
            drive_fault=drive_fault,
            comms_ok=comms_ok,
            within_oem_limits=within_oem_limits,
            signal_quality_score=worst_quality,
            model_confidence=model_confidence,
            severity=severity,
            engineer_permission=engineer_permission,
        )

        contract = MotorDecisionContract(
            motor_id=motor_id,
            timestamp=time.time(),
            health=health,
            fault=fault if verdict.allowed else "withheld_pending_manual_review",
            severity=severity,
            rul_hours=rul.get("rul_hours"),
            maintenance_priority=rul.get("maintenance_priority"),
            confidence=round(model_confidence, 3),
            action=verdict.action,
            allowed=verdict.allowed,
            evidence={
                "fault_probabilities": fault_proba,
                "anomaly": anomaly,
                "signal_quality": {k: r.quality_score for k, r in quality_reports.items()},
                "quality_issues": {k: r.issues for k, r in quality_reports.items() if r.issues},
                "safety_reasons": verdict.reasons,
            },
            audit_id=str(uuid.uuid4()),
        )

        # 5. Audit — append-only, immutable in a real deployment (e.g. write-once object store)
        self.audit_log.append(contract.to_dict())
        return contract


def _severity_from_confidence(fault: str, confidence: float) -> str:
    if fault in ("healthy",):
        return "low"
    if confidence >= 0.85:
        return "high"
    if confidence >= 0.60:
        return "medium"
    return "low"
