Feature: Source ingest and immutable files
  Owners can add evidence to their library and decide when an agent's additions become searchable.

  Background:
    Given the owner has a private library in Azure

  Scenario: A trusted owner adds text directly
    When the owner adds a text source
    Then the source is accepted immediately
    And the source appears in search

  Scenario: An untrusted agent's text waits for owner review
    When an untrusted agent adds a text source
    Then the source waits for owner review
    And the source is absent from search
    When the owner approves the addition
    Then the source appears in search

  Scenario Outline: An agent's web <kind> records where and when it was captured
    When an agent adds a "<kind>" without its web address and capture time
    Then the addition is refused and nothing is saved
    When the agent adds the "<kind>" with its web address and capture time
    And the owner approves the addition
    Then search and the quoted passage show the web address and capture time

    Examples:
      | kind    |
      | article |
      | clip    |

  Scenario: A web address that could run code is refused
    When the owner adds a text source with the address "javascript:alert(1)"
    Then the addition is refused and nothing is saved

  Scenario Outline: Retrying a <kind> addition preserves the existing record and work
    Given the owner has added a <kind> with an idempotency key
    When the owner repeats the same addition
    Then the existing source and work are returned
    And there is still only one source and one work item
    When the owner reuses the key with different contents
    Then the conflicting addition is refused
    And there is still only one source and one work item

    Examples:
      | kind |
      | text |
      | file |

  Scenario Outline: A <transport> upload preserves the original bytes
    When the owner uploads a raster image by <transport>
    Then the original download contains exactly the uploaded bytes
    And the download is an attachment with MIME sniffing disabled and framing denied

    Examples:
      | transport |
      | multipart |
      | streaming |

  Scenario Outline: An upload with <problem> is rejected cleanly
    When the owner submits a file with <problem> by <transport>
    Then the upload is rejected as <result>
    And no source, work item or file contents are stored

    Examples:
      | problem                | transport | result              |
      | "a malformed type"  | streaming | "invalid"           |
      | "a mismatched header"  | streaming | "invalid"           |
      | "executable bytes"     | multipart | "invalid"           |
      | "SVG disguised as text"         | multipart | "invalid"           |
      | "a script extension"   | streaming | "invalid"           |
      | "script contents"      | streaming | "invalid"           |
      | "archive bytes"        | streaming | "invalid"           |
      | "a traversal path"     | multipart | "invalid"           |
      | "a bidi control"       | multipart | "invalid"           |
      | "too many bytes"       | streaming | "over the limit"    |
      | "too many bytes"       | multipart | "over the limit"    |

  Scenario Outline: Requesting a preview of <kind> follows the download policy
    Given the owner has uploaded <kind>
    When the owner asks to preview the original
    Then the original is served as <disposition> with <framing> framing
    And MIME sniffing is disabled

    Examples:
      | kind               | disposition | framing       |
      | "a PDF"            | inline      | "same-origin" |
      | "a raster image"   | inline      | "same-origin" |
      | "an HTML document" | attachment  | denied        |
      | "a text document"  | attachment  | denied        |

  Scenario: Rejecting a pending file prevents the owner from downloading it
    Given an untrusted agent has uploaded a file for review
    And the owner can download the original for review
    When the owner rejects the upload
    And the owner requests the original again
    Then the file appears missing

  Scenario Outline: An original that needs an agent stays downloadable in <storage>
    Given a private <storage> library for media
    When the owner uploads "<file>" as "<mime>" by <transport>
    Then an agent is asked to extract text from the original
    And a preview request returns the unchanged file as a safe attachment

    Examples:
      | storage | file       | mime                   | transport |
      | memory  | voice.m4a  | audio/mp4              | streaming |
      | Azure   | voice.m4a  | audio/mp4              | streaming |
      | memory  | film.mp4   | video/mp4              | multipart |
      | Azure   | film.mp4   | video/mp4              | multipart |
      | memory  | report.bin | application/x-report   | streaming |
      | Azure   | report.bin | application/x-report   | streaming |
      | memory  | icon.svg   | image/svg+xml          | multipart |
      | Azure   | icon.svg   | image/svg+xml          | multipart |
