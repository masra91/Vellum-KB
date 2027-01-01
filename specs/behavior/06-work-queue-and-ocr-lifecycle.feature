Feature: Work queue and OCR lifecycle
  Workers coordinate through time-limited leases.
  Operators can track failures and recover stalled work.
  Readers can search transcribed documents while retaining the original file.

  Scenario Outline: Four workers can submit updates from separate sources in parallel
    Given a private library backed by <storage>
    And the owner queues four updates from separate sources
    When four workers claim and submit those updates in parallel
    Then all four updates are recorded and all four tasks are complete

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Adding a source does not interrupt a leased update
    Given a private library backed by <storage>
    And a worker has claimed an update to an existing entity
    When the owner adds an unrelated source
    Then the worker can submit the update under the same lease

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Workers recover from overlapping entity updates
    Given a private library backed by <storage>
    And two workers claim updates to the same existing entity
    When the first worker submits an update
    Then the second worker's submission reports the changed entity and current library revision
    When the second worker rereads the entity and resubmits against that revision using the same lease
    Then both tasks are complete and the second update is recorded

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Parallel submissions identify a likely match before creating a duplicate
    Given a private library backed by <storage>
    And two workers have claimed separate notes naming the same person
    When the workers submit the person as a new entity in parallel
    Then one submission succeeds and the other reports the saved entity as a likely match
    When the second submission is retried using the reported entity ID and its original lease
    Then both tasks are complete and the library has one entity for the person

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A submission still needs a valid lease and verifiable evidence
    Given a private library backed by <storage>
    And a worker has claimed a task with a source
    Then the worker cannot submit with the wrong lease token
    And the worker cannot submit a quotation missing from the source
    And the worker cannot submit a claim for an unknown entity
    When the lease expires
    Then the worker cannot submit valid results with the expired lease
    And no results from the rejected submissions are recorded

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A follow-up task carries the owner's answer
    Given a private library backed by <storage>
    And a worker has claimed a task with a source
    When the worker asks the owner a question and queues a follow-up check
    And the owner answers the question
    Then the follow-up check includes the question and the owner's answer

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A worker renews a lease and another worker recovers it after expiry
    Given a private library backed by <storage>
    And the owner queues a task
    When the workers compete for the task
    Then exactly one worker receives a lease
    When the lease holder renews the lease
    Then the other worker still cannot claim the task after the original deadline
    When the renewed lease expires
    Then the other worker can claim the same task
    And the former holder cannot submit results
    When the current holder submits results
    Then the task is complete and is no longer claimable

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Retryable failures wait before retry and stop at the attempt limit
    Given a private library backed by <storage>
    And the owner queues a task with two attempts
    When a worker claims it and reports a retryable failure with private diagnostics
    Then the task cannot be claimed during backoff
    And the operator sees a safe error summary
    When the backoff ends and the next attempt fails
    Then the task is dead-lettered and is no longer claimable
    And the operator sees a safe error summary

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Failing and retrying a job without a reason still leaves a clear trail
    Given a private library backed by <storage>
    And the owner queues a task with one attempt
    When a worker reports a failure containing a password without giving a reason
    Then the audit trail records the failure with the password removed
    When the owner retries the failed task without giving a reason
    Then the task is queued again and the audit trail records the retry

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A worker transcribes an uploaded image
    Given a private library backed by <storage>
    When the owner uploads a scanned image
    Then a worker can claim text extraction for the image
    And the worker can download the original for transcription
    And the transcription is absent from search
    When the worker submits the transcription
    Then text extraction is complete and one fact extraction task is queued
    And readers can find the image by its transcription
    And the original download still matches the upload

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A worker's own request for fact extraction is not duplicated
    Given a private library backed by <storage>
    When the owner uploads a scanned image
    Then a worker can claim text extraction for the image
    When the worker submits the transcription and asks for fact extraction
    Then text extraction is complete and one fact extraction task is queued

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Transcription respects an upload with automatic extraction off
    Given a private library backed by <storage>
    When the owner uploads a scanned image with automatic extraction off
    And the owner queues text extraction for the image
    Then a worker can claim text extraction for the image
    When the worker submits the transcription
    Then the task is complete and is no longer claimable
    And readers can find the image by its transcription

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A better transcription keeps earlier citations valid
    Given a private library backed by <storage>
    When the owner uploads a scanned image
    Then a worker can claim text extraction for the image
    When the worker submits the transcription
    And the worker records a claim quoting the transcription
    And the owner queues text extraction for the image
    Then a worker can claim text extraction for the image
    When the worker submits a better transcription
    Then one task to reprocess the image is queued
    And readers find the image by the better transcription and not the earlier one
    And readers can still read the earlier transcription and verify its citation
    And the original download still matches the upload

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Failed transcription preserves the original
    Given a private library backed by <storage>
    When the owner uploads a scanned image
    Then a worker can claim text extraction for the image
    When the worker reports an unrecoverable OCR failure
    Then the task is dead-lettered and is no longer claimable
    And the transcription is absent from search
    And the original download still matches the upload

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Queue access respects permissions and library membership
    Given a private library backed by <storage>
    And the owner queues work for a source
    Then a worker outside the library cannot list or claim the work
    And a read-only collaborator cannot claim work
    When a worker in the library claims the work
    Then the source text is preserved inside an untrusted quotation
    And a read-only collaborator cannot submit results for the lease

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Workers who request the same task <timing> share it
    Given a private library backed by <storage>
    And a source that needs a survey
    When two workers request the same survey <timing>
    Then both workers receive the same task
    And exactly one worker is told that the task already existed

    Examples:
      | storage | timing              |
      | memory  | one after the other |
      | memory  | at the same moment  |
      | Azure   | one after the other |
      | Azure   | at the same moment  |

  Scenario Outline: A finished task can be requested again
    Given a private library backed by <storage>
    And a source that needs a survey
    And a worker has completed a requested survey
    When another worker requests the same survey
    Then a new task is queued alongside the completed one

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Reading a source again replaces its earlier facts
    Given a private library backed by <storage>
    And a worker has recorded a claim and a connection from a source
    When the same source is read two more times
    Then readers find one copy of the claim and the connection
    And the earlier claims are marked as replaced

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Reading a source again leaves facts with other support to the owner
    Given a private library backed by <storage>
    And a worker has recorded a claim that quotes two sources
    When one of those sources is read again with different results
    Then readers still find the claim that quotes two sources
    And the owner is asked whether that claim still stands

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario: Broad sign-in permissions do not change what a role may do with the queue
    Given a private library backed by Azure
    And the owner queues a task
    Then readers, editors and a work-only owner can inspect the queue
    And readers and editors still cannot claim or add work

  Scenario Outline: A graph rebuild can be compared, activated and reversed
    Given a private library backed by <storage>
    And a first agent records facts and the owner answers a question and corrects a fact
    When a different agent rebuilds from the shared sources using another model
    Then only the original graph is visible while the owner compares generations
    When the owner switches to the rebuilt graph
    Then only the rebuilt facts, links and their extraction run are visible
    And switching back restores the original graph with the same owner decisions

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A worker previews a reading with three independent errors
    Given a private library backed by <storage>
    And a source that needs a survey
    When a worker previews a bad quote, an unknown subject and a missing link endpoint
    Then all three fields have fixes and the worker can commit with the same lease and key

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A compressed image is returned beside the original
    Given a private library backed by <storage>
    When the owner uploads a scanned image with automatic extraction off
    And a worker uploads a smaller image under a compression lease
    Then only the committed version can be downloaded as an attachment
    And the original download still matches the upload
    And a worker can choose the method when the job leaves it open

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Graph generation administration is restricted to owners
    Given a private library backed by <storage>
    Then readers, workers and companions cannot inspect, rebuild or switch generations
    And generation writes require a reason and reject a foreign origin

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: The owner undoes a replacement reading
    Given a private library backed by <storage>
    And a worker has recorded a claim and a connection from a source
    When another reading replaces the facts
    Then only the owner can undo the new reading
    And readers find one copy of the claim and the connection

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Later work blocks undo
    Given a private library backed by <storage>
    And a worker has recorded a claim and a connection from a source
    When another reading replaces the facts
    Then trying to undo the first reading names the later work and changes nothing
    And readers find one copy of the claim and the connection

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A model description helps discovery but cannot support a claim
    Given a private library backed by <storage>
    When the owner uploads a scanned image with automatic extraction off
    And a worker describes the image
    Then readers find a labelled description separate from the passage
    And neither citation checks nor claim submissions accept the description
    When the owner queues text extraction for the image
    Then a worker can claim text extraction for the image
    When the worker submits the transcription
    Then readers can find the image by its transcription
    And readers find a labelled description separate from the passage
    And neither citation checks nor claim submissions accept the description

    Examples:
      | storage |
      | memory  |
      | Azure   |
