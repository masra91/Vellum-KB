Feature: Audit, changes and maintenance
  Operators can account for library activity, readers can catch up on visible changes, and routine maintenance preserves the library.

  Scenario Outline: The audit trail preserves activity in <storage>
    Given a private library in <storage> contains two sources
    When the owner reads an original passage and a read-only connection is denied the same action
    Then the audit trail shows the writes, the read and the denial with their actors and reasons
    And the audit trail omits the credentials and original passage
    When the owner inspects the same recorded activity again
    Then the original entries are identical
    When connections with read or write access try to inspect the audit trail
    Then access is denied
    When a connection with admin access inspects the audit trail
    Then it sees the same original entries as the owner

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: Everyday activity in <storage> explains itself
    Given a private library in <storage> contains two sources
    When the owner adds a source without giving a reason
    Then the audit trail records which source was added
    When the owner sends different text under the same request key
    Then the request is refused and the audit trail records a rejected write
    And the audit trail does not say the refused source was added

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: The change feed in <storage> can be read one page at a time over <interface>
    Given a private library in <storage> contains two sources
    And the library has indexed an entity and a claim
    When the owner follows every change page over <interface>
    Then all visible source, entity, claim and audit changes appear exactly once
    And the total counts agree on every page
    When the owner requests changes after the latest activity over <interface>
    Then the change feed is empty
    When a read-only connection opens the change feed over <interface>
    Then the source summaries omit original text and audit activity

    Examples:
      | storage | interface |
      | memory  | REST      |
      | memory  | MCP       |
      | Azure   | REST      |
      | Azure   | MCP       |

  Scenario Outline: Two readers catch up independently in <storage> over <interface>
    Given a private library in <storage> contains two sources
    When a reader saves the first change number over <interface>
    And another source arrives before the next page
    Then both readers can resume over <interface> without losing a source or its queued job
    And reading again after the last number returns no changes over <interface>

    Examples:
      | storage | interface |
      | memory  | REST      |
      | memory  | MCP       |
      | Azure   | REST      |
      | Azure   | MCP       |

  Scenario Outline: The change feed in <storage> rejects incompatible continuations over <interface>
    Given a private library in <storage> contains two sources
    And the library has indexed an entity and a claim
    When the owner reuses a source continuation for entity changes over <interface>
    Then the continuation is rejected
    When the owner uses a malformed change continuation over <interface>
    Then the continuation is rejected

    Examples:
      | storage | interface |
      | memory  | REST      |
      | memory  | MCP       |
      | Azure   | REST      |
      | Azure   | MCP       |

  Scenario: Scheduled authentication cleanup preserves active credentials
    Given Azure holds active and expired OAuth authorization codes
    And Azure holds active and expired personal access tokens
    And Azure holds active and expired browser session revocation records
    When the operator runs scheduled authentication cleanup
    Then only the expired authentication records are removed
    And the active personal access token still authenticates

  Scenario: Azure maintenance preserves indexed evidence and the backup
    Given a private library in Azure contains two sources
    And the library has indexed an entity and a claim
    And Azure holds an old unreferenced upload
    When the operator rebuilds the search snapshot and backs up the library
    And the operator collects unreferenced storage
    Then the unreferenced upload is gone
    And the backup still contains the indexed library records
    And the indexed evidence stays searchable and the original passage stays available

  Scenario: Nightly maintenance continues after one library's search index fails
    Given a tenant has three libraries with old unreferenced uploads
    And the second library's search snapshot cannot be replaced
    When nightly maintenance runs for the tenant
    Then both healthy libraries have a backup and a rebuilt search index
    And all three libraries' unreferenced uploads are gone
    And the maintenance report identifies only the second library's index rebuild as failed

  Scenario: The next nightly run includes a library created after bootstrap
    Given nightly maintenance has run for the tenant's initial library
    When the tenant administrator creates another library
    And nightly maintenance runs for the tenant
    Then the new library has a backup and a rebuilt search index and its unreferenced upload is gone

  Scenario: Nightly maintenance copies only new source files to the backup account
    Given a private library in Azure contains two sources
    And the library holds an uploaded image
    When nightly maintenance runs with a separate backup account
    Then the report gives the number and total size of the source files copied
    When nightly maintenance runs with a separate backup account
    Then the report shows that no source file was copied again

  Scenario: A library is restored from the backup account alone
    Given a private library in Azure contains two sources
    And the library has indexed an entity and a claim
    And the library holds an uploaded image
    And nightly maintenance runs with a separate backup account
    When the operator restores the library into empty storage
    Then every restored record matches the backup
    And every restored source file matches its recorded hash
    And the restored library can be searched and its original passage can be read

  Scenario: A missing source file fails the nightly backup
    Given a private library in Azure contains two sources
    And an original source file has disappeared from the library's storage
    When nightly maintenance runs with a separate backup account
    Then the maintenance report names the missing source file and marks the backup as failed
