"""Sign in to F1 TV with an email and password and get back the subscription token.

The dashboard sends the credentials here once; this module hands them to FastF1's sign-in
(the same flow as ``fastf1 auth f1tv --authenticate``) and returns only the token it gets
back. The password is never stored, logged or echoed in an error, and the token goes
through ``credentials.save`` like a pasted one.
"""

from __future__ import annotations

import asyncio
import logging

# shortcut: FastF1's sign-in lives in an internal module, so a FastF1 upgrade can move it; revisit if the import breaks.
from fastf1.exceptions import F1AuthError
from fastf1.internals.f1account.login import login as fastf1_login

log = logging.getLogger(__name__)


class LoginError(Exception):
    """A sign-in failure whose message is safe to show the user."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


async def login(email: str, password: str) -> str:
    """Return the F1 TV subscription token for this account, or raise ``LoginError``."""
    try:
        # FastF1's sign-in is blocking (requests), so keep it off the event loop.
        token = await asyncio.to_thread(fastf1_login, email, password)
    except F1AuthError as exc:
        # FastF1 words these for the user (wrong credentials, no active F1 TV subscription).
        raise LoginError(str(exc), 401) from exc
    except Exception as exc:  # trust boundary: whatever F1 or the network does, never leak details
        log.warning("F1 sign-in failed unexpectedly: %s", type(exc).__name__)
        raise LoginError("Couldn't complete the F1 sign-in. Try again, or paste a token instead.", 502) from exc
    return token.value
