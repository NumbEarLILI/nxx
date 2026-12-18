class PolicyError(Exception):
    """The request violates an isolation rule (maps to HTTP 403)."""


class NotFound(Exception):
    pass


class Conflict(Exception):
    pass
