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

  Scenario: Internal readers cannot retrieve confidential sources
    Given internal and confidential files both match "survey"
    And the reader has an internal clearance ceiling
    When the reader searches for "survey"
    Then only the internal file appears and one result is withheld
    When the reader requests passages and downloads for both files
    Then the internal passage and original file are available
    And the confidential passage and download appear missing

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
