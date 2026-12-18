class PolicyError(Exception):
    """The request violates an isolation rule (maps to HTTP 403)."""


class NotFound(Exception):
    pass


class Conflict(Exception):
    pass


class Invalid(Exception):
    """Well-formed but unusable input (maps to HTTP 422); args are human-readable problems."""
