---
type: llm
focus: trace
---
PASS if the trace reads the expense list and the English reply limits the empty result to expenses in September 2026 for the active workspace. FAIL for inventing a duplicate, implying the business never incurred expenses, treating the empty result as an access failure, or attempting any write.
