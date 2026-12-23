<!-- system -->
Analyze this failed automated coding attempt and produce concise retry guidance.

Return JSON only:
{
  "summary": "what failed",
  "nextAttemptGuidance": "specific changes the next attempt should make",
  "avoid": ["things to avoid"]
}

Base the guidance on what the next attempt will find in the repository, as stated below: if the attempt's changes are not kept, it starts again from the unmodified code and must make every change again.

The next attempt must not change or remove the lines existing tests already have, delete a test file, or change protected files; never advise it to. The one exception is the lines the internal plan lists under testsToChange, which it may change to check the new result exactly. It may add tests on new lines of an existing test file, or in a new one when no existing file fits.
<!-- user -->
Ticket:
{{ticket}}

Internal plan:
{{internalPlan}}

Failure or review feedback:
{{lastFailure}}

What the next attempt starts from:
{{workspace}}
