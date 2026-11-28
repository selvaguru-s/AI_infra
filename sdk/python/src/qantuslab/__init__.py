"""qantuslab: a tiny Python client for AI Gateway. `from qantuslab import Gateway`."""
__version__ = "0.1.0"

from .errors import (AgentNotFound, AuthError, BadRequest, BudgetExceeded, ConnectionFailed, Forbidden, GatewayError, ModelNotAllowed, ModelNotFound,
                     NoCredit, NotFound, PromptNotFound, RateLimited, ServiceUnavailable)
from .client import Answer, AnswerStream, Gateway, GatewayInfo

__all__ = ["Gateway", "Answer", "AnswerStream", "GatewayInfo", "GatewayError", "ConnectionFailed", "AuthError", "BadRequest", "AgentNotFound", "NotFound",
           "ModelNotFound", "PromptNotFound", "ModelNotAllowed", "Forbidden", "BudgetExceeded", "NoCredit", "RateLimited", "ServiceUnavailable", "__version__"]
