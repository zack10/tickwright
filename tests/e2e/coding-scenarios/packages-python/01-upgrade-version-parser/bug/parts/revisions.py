from packaging.version import parse


def sort_revisions(revisions):
    """The revisions of a part, oldest first."""
    return sorted(revisions, key=parse)


def latest_revision(revisions):
    """The newest revision that is not a test release (such as 2.0b1), or None."""
    released = [revision for revision in revisions if not parse(revision).is_prerelease]
    return sort_revisions(released)[-1] if released else None
