Feature: Indexing and hybrid extraction
  Readers can find and cite searchable text while the library preserves the original evidence.

  Scenario Outline: The library extracts <format> without agent work in <storage>
    Given the owner has a private library in <storage>
    When the owner uploads <format> with automatic work disabled
    Then the expected text is available immediately
    And the text appears in search and can be cited
    And no extraction work is queued

    Examples:
      | storage | format      |
      | memory  | "plain text"|
      | memory  | Markdown    |
      | memory  | JSON        |
      | memory  | CSV         |
      | memory  | HTML        |
      | Azure   | "plain text"|
      | Azure   | Markdown    |
      | Azure   | JSON        |
      | Azure   | CSV         |
      | Azure   | HTML        |

  Scenario Outline: Embedded PDF text keeps its page anchors in <storage>
    Given the owner has a private library in <storage>
    When the owner uploads a two-page PDF with embedded text and disables automatic work
    Then each page's text is available with its original page number
    And the text appears in search and can be cited
    And no extraction work is queued

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario Outline: A <format> waits for OCR in <storage>
    Given the owner has a private library in <storage>
    When the owner uploads a <format>
    Then the source is marked as needing OCR
    And the expected text is absent from search and cannot be cited
    And one OCR task is queued for the source
    When an agent completes OCR with the expected text
    Then the text appears in search and can be cited
    And the original download contains exactly the uploaded bytes

    Examples:
      | storage | format           |
      | memory  | scan             |
      | memory  | "image-only PDF" |
      | memory  | "over-budget PDF"|
      | Azure   | scan             |
      | Azure   | "image-only PDF" |
      | Azure   | "over-budget PDF"|

  Scenario Outline: The owner can disable automatic OCR work in <storage>
    Given the owner has a private library in <storage>
    When the owner uploads a scan with automatic OCR work disabled
    Then the source is marked as needing OCR
    And the expected text is absent from search and cannot be cited
    And no extraction work is queued

    Examples:
      | storage |
      | memory  |
      | Azure   |

  Scenario: Rebuilding the Azure search index preserves both forms of evidence
    Given the owner has a private library in Azure
    And the library has an older text-only source and an HTML file with derived text
    When the operator rebuilds the entire search index
    Then both sources remain searchable and citable
    And both original downloads keep their exact bytes

  Scenario Outline: Azure refuses to serve corrupted <content>
    Given the owner has a private library in Azure
    And the library has an HTML file with derived text
    When the stored <content> is changed outside the library
    Then reading the <content> fails its integrity check
    And the other form remains available unchanged

    Examples:
      | content          |
      | "original bytes" |
      | "derived text"   |
