Feature: Auth, identity and privacy
  A library owner decides who can sign in and what readers and connected agents can see.

  Background:
    Given the owner has a private library

  Scenario Outline: An empty allowlist closes sign-in for <provider>
    Given the allowlist is empty
    When a visitor signs in with <provider>
    Then sign-in is denied
    And the recovery page shows only the visitor's verified <provider> recovery identifier
    And the visitor receives no browser session

    Examples:
      | provider  |
      | Microsoft |
      | Google    |

  Scenario: A shared email address does not join accounts
    Given both accounts are approved to sign in
    And the Microsoft and Google accounts report the same email address
    When the visitor signs in separately with each provider
    Then the two sessions identify different accounts
    And only the Microsoft account can see the owner's library

  Scenario Outline: Anonymous requests require authentication
    When an anonymous caller opens <interface>
    Then the caller is asked to authenticate and receives no library contents

    Examples:
      | interface        |
      | "the space API"  |
      | MCP              |

  Scenario Outline: Private libraries stay inside their tenant and membership
    Given the owner's library uses <storage>
    And <visitor> has signed in
    When the visitor lists libraries and requests the owner's library directly
    Then the owner's library is absent from the list
    And opening the private library looks the same as opening a missing library

    Examples:
      | storage  | visitor                        |
      | memory   | "another tenant's owner"       |
      | memory   | "a non-member"                 |
      | Azure    | "another tenant's owner"       |
      | Azure    | "a non-member"                 |

  Scenario: A connection to one library cannot retrieve another library's files
    Given the owner belongs to a second private library
    And files in both libraries match "survey"
    And a connection may read sources only in the first library
    When the connection searches both libraries for "survey"
    Then only the first library's file appears
    When the connection requests the passage and download for each file
    Then the first library's passage and original file are available
    And the second library's passage and original file are not

  Scenario: A bearer token is limited to its permitted library and actions
    Given the owner belongs to a second private library
    And a bearer token permits reading only in the first library
    When the token holder reads from both libraries and tries to add a source
    Then the token can read only the first library
    And the token cannot add a source

  Scenario: A bearer token is limited by its daily item quota
    Given a bearer token permits one addition per day in the library
    When the token holder adds two different sources
    Then the first addition succeeds
    And the second addition is rejected because the daily quota is exhausted

  Scenario: Revoking a bearer token takes effect immediately
    Given a bearer token permits reading only in the first library
    When the token holder opens the first library
    Then the first library opens successfully
    When the operator revokes the token and the holder tries again
    Then the holder must authenticate again

  Scenario Outline: Browser writes need same-origin and CSRF verification
    Given the owner signs in with Microsoft
    When the owner submits a new source with <origin> and <verification>
    Then the write is <result>

    Examples:
      | origin           | verification           | result   |
      | "same origin"    | "valid verification"   | accepted |
      | "same origin"    | "missing verification" | refused  |
      | "same origin"    | "invalid verification" | refused  |
      | "foreign origin" | "valid verification"   | refused  |
      | "missing origin" | "valid verification"   | refused  |

  Scenario: Signing out invalidates the browser session
    Given the owner signs in with Microsoft
    When the owner signs out
    Then the browser is told to clear the session
    And a later request using the previous session must authenticate again

  Scenario: The owner chooses what a connected client may do in each library
    Given the owner has three more private libraries
    And the owner signs in with Microsoft
    When the owner reviews a new client's request to connect
    Then every library is offered with no access selected
    When the owner grants read-only, worker, and companion access in the first three libraries respectively
    Then the client can only read in the first library
    And the client can process work and read in the second library
    And the client can add sources and read in the third library
    And the fourth library stays closed to the client
    And a library created later stays closed to the client

  Scenario: Approving a client without choosing any library grants nothing
    Given the owner signs in with Microsoft
    When the owner approves a new client without choosing any access
    Then the client is connected but every library stays closed to it

  Scenario Outline: An approval that does not match the consent page is refused
    Given the owner signs in with Microsoft
    When the owner's approval includes <change>
    Then the approval is refused and no client is connected

    Examples:
      | change                                |
      | "a library that was not offered"      |
      | "an access level that does not exist" |
      | "a new legacy admin grant"            |

  Scenario: Changed permissions apply to the client's next request
    Given the owner signs in with Microsoft
    And a connected client may write in the library
    When the owner limits the client to reading
    Then the client's next attempt to add a source is refused
    And the client can still read the library
    When the owner removes the client's access to the library
    Then the client's next attempt to read is refused

  Scenario: Revoking a connected client cuts it off immediately
    Given the owner signs in with Microsoft
    And a connected client may write in the library
    When the owner revokes the client
    Then the client must authorize again on its next request
    And the client cannot renew its access
    And the owner sees the client listed as revoked

  Scenario: A recently used connection stays active and an idle connection expires
    Given the owner signs in with Microsoft
    And a connected client may read in the library
    When the client renews its access every 15 days for 45 days
    Then the client can still read the library
    And the owner sees the connection end date move forward
    When the client goes unused for another 31 days
    Then the client must authorize again on its next request
    And the client cannot renew its access

  Scenario: Only the owner's signed-in session manages connected clients
    Given the owner signs in with Microsoft
    And a connected client may write in the library
    When a holder of a library bearer token tries to list, change and revoke connected clients
    Then each attempt is refused and recorded
    And the client keeps the access the owner chose

  Scenario Outline: A reconnected agent keeps its identity and permissions
    Given the owner's library uses <storage>
    And the owner signs in with Microsoft
    And a connected client may write in the library
    And the client adds a source with a retry key
    When the owner approves the client again as the same agent
    Then the agent keeps its connection ID, name and permissions
    And retrying the addition returns the original source instead of adding another
    And the previous sign-in can neither call Vellum nor renew its access

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario: A revoked agent returns only when the owner chooses it again
    Given the owner signs in with Microsoft
    And a connected client may write in the library
    When the owner revokes the client
    Then the client cannot renew its access
    When the owner approves a new client without choosing the revoked agent
    Then the revoked agent stays revoked
    When the owner approves the client again as the same agent
    Then the agent keeps its connection ID, name and permissions
    And the previous sign-in can neither call Vellum nor renew its access

  Scenario: An owner cannot reconnect another person's agent
    Given both accounts are approved to sign in
    And the owner signs in with Microsoft
    And a connected client may write in the library
    When another approved person tries to reconnect the owner's agent as their own
    Then the attempt is refused and the owner's agent keeps working
