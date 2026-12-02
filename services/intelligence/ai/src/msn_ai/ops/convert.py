"""Protobuf ↔ model conversion of the triage agent (`IntelligenceService.TriageDeployment`, api/proto/msn/ai/v1/ai.proto).

The proto mirrors models.py field for field (snake_case), so conversion goes through the JSON mapping: proto3 `optional`
fields (healthy, baseline, threshold, higher_is_worse) keep their presence — unset ⇒ the model default — and every other
field is printed with its default so required model fields (e.g. MetricDelta.current = 0) survive. Pure: no I/O.
"""
from __future__ import annotations

from typing import Any

from google.protobuf import json_format

from .models import TriageReport, TriageRequest


def request_from_pb(req: Any) -> tuple[TriageRequest, str]:
    """`TriageDeploymentRequest` → (`TriageRequest`, mode). Raises pydantic.ValidationError on an invalid request."""
    d = json_format.MessageToDict(req, always_print_fields_with_no_presence=True, preserving_proto_field_name=True)
    d.pop("scope", None)
    mode = str(d.pop("mode", "") or "").strip().lower()
    return TriageRequest.model_validate(d), mode


def report_to_pb(report: TriageReport, message: Any) -> Any:
    """`TriageReport` → the given (empty) `DeploymentTriageReport` message, filled in place and returned."""
    json_format.ParseDict(report.model_dump(mode="json"), message, ignore_unknown_fields=True)
    return message


__all__ = ["report_to_pb", "request_from_pb"]
