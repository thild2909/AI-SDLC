from __future__ import annotations

import pytest

CLEAR_REQUEST = """Add password reset via email so that users can recover their account
- Given a registered user, when they request a reset, then an email with a single-use link is sent within 60 seconds
- Given an expired link, when it is used, then the API returns 410 and an error message
- When an unknown email is submitted the response is 202 without revealing whether the account exists
- Given a valid link, when a new password is submitted, then the password is stored hashed in the database
Out of scope: SMS reset
Only the reset endpoint and email template are in scope. The link must not be reusable."""

VAGUE_REQUEST = "Make login better"


@pytest.fixture
def clear_request() -> str:
    return CLEAR_REQUEST
