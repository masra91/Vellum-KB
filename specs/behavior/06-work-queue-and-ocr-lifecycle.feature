Feature: Work queue and OCR lifecycle
  Workers coordinate through time-limited leases.
  Operators can track failures and recover stalled work.
  Readers can search transcribed documents while retaining the original file.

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

  Scenario Outline: A worker transcribes an uploaded image
    Given a private library backed by <storage>
    When the owner uploads a scanned image
    Then a worker can claim text extraction for the image
    And the worker can download the original for transcription
    And the transcription is absent from search
    When the worker submits the transcription
    Then the task is complete and is no longer claimable
    And readers can find the image by its transcription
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

  Scenario Outline: Queue access respects permissions and source clearance
    Given a private library backed by <storage>
    And the owner queues work for a confidential source
    Then workers with lower clearance see no work to list or claim
    And a read-only collaborator cannot claim work
    When a cleared worker claims the confidential work
    Then the source text is preserved inside an untrusted quotation
    And a read-only collaborator cannot submit results for the lease

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario: Broad sign-in permissions do not change what a role may do with the queue
    Given a private library backed by Azure
    And the owner queues a task
    Then readers, editors and a work-only owner can inspect the queue
    And readers and editors still cannot claim or add work
