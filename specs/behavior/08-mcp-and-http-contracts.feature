Feature: MCP and HTTP contracts
  Connected agents and browser clients can discover the service and use only the capabilities they have been granted.

  Background:
    Given the service hosts a private library

  Scenario: A legacy admin agent discovers the complete capability catalog
    When the agent requests the MCP tool catalog
    Then exactly the 27 advertised library capabilities are available

  Scenario Outline: Agents only have to explain an undo on the <backend> library store
    Given an agent can use every capability on the <backend> library store
    When the agent requests the MCP tool catalog
    Then reads leave a reason out of their schemas and only undoing a commit requires one
    And every read succeeds without a reason and is recorded in the audit trail
    And a reason volunteered on a read is ignored
    And every other write accepts an optional reason and records what happened without one
    And undoing a commit without a reason is refused before it reaches the library

    Examples:
      | backend   |
      | in-memory |
      | Azure     |

  Scenario: An oversized file added by an agent comes back with a ready upload link
    When the agent adds a file too large to send inline
    Then it receives an upload link and nothing is stored yet
    When the agent posts the file to that link
    Then the file is stored as a source


  Scenario: A read-only agent takes stock of a library without search words
    Given the library holds several sources
    When a read-only agent browses the sources one page at a time without naming a space
    Then every source is listed exactly once without its text
    And the browsing is recorded in the audit trail
    When the agent browses a space outside its grant
    Then the browse is refused

  Scenario: Tool discovery combines the roles of reachable spaces
    Given an agent has the worker role in one library and the companion role in another
    When the agent requests its tool list
    Then the list contains both role sets and omits owner-only capabilities
    And each role can be used only in the library that granted it

  Scenario: A standalone question can be asked and claimed in a companion library
    Given an agent has the worker role in one library and the companion role in another
    When the agent asks and claims a question through MCP
    Then both operations succeed only in the companion library

  Scenario: A connected agent uses a granted space ID in uppercase
    When the agent searches the granted space using its stored ID and again using uppercase
    Then both searches return the same results

  Scenario: A connected agent asks for spaces outside its grant
    When the agent searches a private space outside its grant and a nonexistent space
    Then both refusals tell the agent to retry using only the granted space

  Scenario: A new agent finds its way with no prior knowledge
    Given an agent has just connected with access to one space
    Then the server instructions tell it to start with kb_start and explain lookup and the worker loop
    When the agent calls kb_start with no arguments
    Then it learns its identity, its permission in that space and the open work and reviews there
    And it can search without naming a space

  Scenario: An agent with several spaces is asked to choose one
    When an agent that can reach two spaces searches without naming one
    Then it is told to retry with one of those two space IDs

  Scenario: An agent with no reachable space learns nothing about other spaces
    When an agent whose membership is gone calls kb_start and searches without naming a space
    Then no space is listed or named

  Scenario Outline: Search refuses <input> over <interface>
    When the owner submits a search with <input> over <interface>
    Then the client receives a validation error without search results

    Examples:
      | input                  | interface |
      | "an unknown field"     | MCP       |
      | "an unknown field"     | REST      |
      | "a blank query"        | MCP       |
      | "a blank query"        | REST      |
      | "an oversized query"   | MCP       |
      | "an oversized query"   | REST      |
      | "a zero page limit"    | MCP       |
      | "a zero page limit"    | REST      |
      | "an excessive limit"   | MCP       |
      | "an excessive limit"   | REST      |

  Scenario Outline: Private requests fail closed over <interface>
    When an anonymous caller requests library data over <interface>
    Then the service requires authentication
    When a read-only caller attempts to write, read original passages and inspect the audit log over <interface>
    Then all three operations are denied
    When callers outside the tenant or the granted library request private data over <interface>
    Then their responses match requests for missing data

    Examples:
      | interface |
      | MCP       |
      | REST      |

  Scenario Outline: A single signed grant downloads <file> as <disposition>
    Given the owner has requested a signed grant for <file>
    When the recipient downloads the original with a single grant and <preference>
    Then the exact original bytes are returned as <disposition>
    And the response prevents caching and MIME sniffing

    Examples:
      | file    | preference          | disposition |
      | image   | "no preference"     | attachment  |
      | image   | "inline preference" | inline      |
      | text    | "inline preference" | attachment  |

  Scenario: A signed download grant is reusable until its five-minute lifetime ends
    Given the owner has requested a signed grant for text
    Then the grant lasts five minutes
    When the recipient downloads the original with a single grant and "no preference"
    Then the exact original bytes are returned as attachment
    And the response prevents caching and MIME sniffing
    When the recipient reuses the same grant just before it expires
    Then the exact original bytes are returned as attachment
    And the response prevents caching and MIME sniffing
    When the recipient reuses the same grant once its lifetime has ended
    Then the service requires authentication

  Scenario Outline: A signed download fails with <problem>
    Given the owner has requested a signed grant for text
    When the recipient attempts a download with <problem>
    Then the service requires authentication

    Examples:
      | problem                 |
      | "a tampered grant"      |
      | "an expired grant"      |
      | "a different library"   |
      | "a different file"      |
      | "two copies of the grant" |

  Scenario: Clients can discover the running service and its OAuth endpoints
    When an anonymous client probes the service and opens the OAuth discovery documents
    Then the service reports that it is running
    And the documents identify the protected MCP resource and authorization endpoints

  Scenario: The health check reports liveness while backing-store reads fail
    Given reads from the backing store are failing
    When an anonymous client checks the service health
    Then the service reports that it is running

  Scenario: Browser writes require CSRF proof
    Given the owner has an authenticated browser session
    When the browser submits a source without CSRF proof
    Then the write is refused
    When the browser submits the source with same-origin CSRF proof
    Then the source is accepted

  Scenario Outline: Search refuses an unusable continuation over <interface>
    Given the owner has a continuation for a search with more results
    When the owner uses a malformed continuation or reuses it under a different grant over <interface>
    Then both continuation requests fail cleanly

    Examples:
      | interface |
      | MCP       |
      | REST      |

  Scenario: An authenticated owner creates a private space
    Given the owner has an authenticated browser session
    When the browser requests a new space without valid CSRF proof
    Then the write is refused
    When the browser requests a new space with same-origin CSRF proof
    Then the owner can see the new private space in the space list
    When the browser repeats the space creation request
    Then the service reports that the space already exists
