import re

from packaging.version import InvalidVersion, Version


def _key(revision):
    # Old part numbers (rev7) are not versions: they come before every version, their numbers compared as numbers.
    try:
        return (1, Version(revision))
    except InvalidVersion:
        parts = re.findall(r"\d+|[a-z]+", revision.lower())
        return (0, [(1, int(part), "") if part.isdigit() else (0, 0, part) for part in parts])


def _is_test_release(revision):
    try:
        return Version(revision).is_prerelease
    except InvalidVersion:
        return False


def sort_revisions(revisions):
    """The revisions of a part, oldest first."""
    return sorted(revisions, key=_key)


def latest_revision(revisions):
    """The newest revision that is not a test release (such as 2.0b1), or None."""
    released = [revision for revision in revisions if not _is_test_release(revision)]
    return sort_revisions(released)[-1] if released else None
