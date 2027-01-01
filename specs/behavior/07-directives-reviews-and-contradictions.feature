Feature: Directives, reviews and contradictions
  Collaborators can propose guidance on shared knowledge for owner review.
  Review decisions retain their attribution, and their rationale when one is given.
  Conflicting accounts stay available with their supporting evidence.

  Scenario Outline: An owner decides a proposed directive
    Given a private library backed by <storage>
    And a collaborator proposes guidance for a shared source
    Then collaborators can list the proposed guidance among pending reviews
    When the owner <decision> the directive with a rationale
    Then the decision is attributed to the owner and retains the rationale
    And the directive review leaves the pending queue
    And a second decision on the same review is refused

    Examples:
      | storage | decision |
      | memory  | accepts  |
      | Azure   | accepts  |
      | memory  | rejects  |
      | Azure   | rejects  |

  Scenario Outline: Guidance is visible only inside its library
    Given a private library backed by <storage>
    And the owner proposes guidance for a source
    Then the owner can list the proposed guidance among pending reviews
    And someone outside the library cannot see the guidance
    When someone outside the library proposes guidance for the source
    Then the proposal is refused and no extra review is created
    And a read-only collaborator cannot propose guidance even for a shared source

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Conflicting accounts stay available while a reviewer decides
    Given a private library backed by <storage>
    And a worker records a claim supported by a source quotation
    When a worker records a conflicting claim with a supporting quotation
    Then both accounts remain available in evidence and the conflicting claim is flagged as disputed
    And both claims are brought to the owner for review
    When the owner resolves the conflict review by keeping both accounts
    Then the decision is attributed to the owner and retains the rationale
    And the conflict review leaves the pending queue
    And the work that raised the review is complete
    And both accounts remain available in evidence and the conflicting claim is flagged as disputed

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Invalid and unauthorized review decisions leave the queue intact
    Given a private library backed by <storage>
    And the owner proposes guidance for a source
    When a reviewer tries to decide a missing review
    Then the review appears unavailable without exposing its contents
    When a reviewer outside the library tries to decide the review
    Then the decision is refused without exposing the review
    When the owner submits a decision outside the offered options
    Then the decision is refused and the review remains open
    And a collaborator without review permission cannot decide the review

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: An accepted correction takes effect everywhere
    Given a private library backed by <storage>
    And a worker records a claim supported by a source quotation
    And a collaborator proposes a correction of that claim
    When the owner accepts the directive with a rationale
    Then the corrected claim no longer appears in search, evidence or the entity
    And the entity lists the accepted correction
    And the next worker on the source is told about the correction

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Processing a source again does not undo a correction
    Given a private library backed by <storage>
    And a worker records a claim supported by a source quotation
    And a collaborator proposes a correction of that claim
    And the owner accepts the directive with a rationale
    When a worker records the corrected claim again from the same source
    Then the owner is asked about the repeated claim, with the correction cited
    And the corrected claim no longer appears in search, evidence or the entity

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A rejected correction changes nothing
    Given a private library backed by <storage>
    And a worker records a claim supported by a source quotation
    And a collaborator proposes a correction of that claim
    When the owner rejects the directive with a rationale
    Then the claim still appears in search, evidence and the entity
    And neither the entity nor the next worker mentions the correction

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: The owner answers a question in their own words
    Given a private library backed by <storage>
    And a worker has asked the owner a question and queued a follow-up that waits for the answer
    When the owner answers in their own words through the <channel> without choosing an option
    Then the owner's exact words are found in search and can be cited
    And the waiting follow-up receives the question and the owner's exact words
    And one task is queued to add the answer to the library
    When two agents pass on the same answer again
    Then the library still holds one copy of the answer and one task for it
    And a different answer to the same question is refused

    Examples:
      | storage | channel |
      | memory  | agent   |
      | Azure   | agent   |
      | memory  | viewer  |
      | Azure   | viewer  |

  Scenario Outline: Approving a merge makes both records retrievable through one entity
    Given a private library backed by <storage>
    And a worker asks to merge two entities with separate quoted facts
    When the owner approves the entity merge
    Then the old name and ID find the survivor and both sets of evidence
    And browsing lists only the survivor
    When a worker updates the retired ID
    Then the commit returns the survivor ID and the redirection
    When the owner undoes the approved entity merge
    Then both entities and their original claims are independently visible

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A declined entity merge requires new evidence to propose again
    Given a private library backed by <storage>
    And a worker asks to merge two entities with separate quoted facts
    When the owner declines the entity merge
    Then both entities and their original claims are independently visible
    When a worker proposes the reversed pair with the same evidence
    Then no new merge review is raised
    When the worker proposes the pair with a new source
    Then an open merge review is raised

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: An owner dismisses a question a companion has claimed
    Given a private library backed by <storage>
    When a companion asks a standalone question and claims it
    Then a second companion cannot see or claim that open question
    When the owner dismisses the claimed question in the Viewer
    Then the question is dismissed with the owner's rationale and no answer source
    And a repeat question resurfaces only with confirmed new evidence

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: An owner decides an import even if the selection includes unrelated reviews
    Given a private library backed by <storage>
    And the owner proposes guidance for a source
    And an importer submits two notes for approval
    Then a companion cannot decide the import
    When the owner approves the import alongside a missing review and the guidance
    Then both notes enter processing and only the missing review and guidance are listed as failures
    And the owner can list the proposed guidance among pending reviews

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: An owner approves an import without giving a reason
    Given a private library backed by <storage>
    And an importer submits two notes for approval
    When the owner approves the import without giving a reason
    Then both notes enter processing
    And the audit trail names each approved note
    And no reason is shown as the owner's own words

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: An owner's answer explains itself
    Given a private library backed by <storage>
    And a worker has asked the owner a question and queued a follow-up that waits for the answer
    When the owner answers in their own words without giving a reason
    Then the owner's exact words are found in search and can be cited
    And the audit trail quotes the question and the answer on one line
    And no reason is shown as the owner's own words

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Declining an import twice leaves the notes blocked
    Given a private library backed by <storage>
    And an importer submits two notes for approval
    When the owner declines the import and repeats the decision
    Then both notes stay blocked with the same reason and no work is queued

    Examples:
      | storage |
      | memory  |
      | Azure   |
