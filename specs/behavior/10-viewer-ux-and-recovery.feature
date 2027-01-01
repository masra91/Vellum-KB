Feature: Human viewer experience and recovery
  A person reading their library can trust what the viewer shows and recover when something goes wrong.

  Scenario Outline: A server that opens with <problem> never turns into sample data
    Given a live server that answers every request with <problem>
    When the owner opens the viewer
    Then the viewer reports a problem
    And no sample library is loaded

    Examples:
      | problem                       |
      | "a server error"              |
      | "a server error cut off"      |
      | "an unhealthy status"         |
      | "unreadable data"             |
      | "a maintenance page"          |

  Scenario Outline: A failure while browsing stays a live failure for <failure>
    Given the owner is signed in to a live server
    When browsing the library meets <failure>
    Then the viewer reports that failure
    And the viewer is still connected to the live server

    Examples:
      | failure                       |
      | "an expired sign-in"          |
      | "a refused permission"        |
      | "a server error"              |
      | "a server error cut off"      |
      | "unreadable data"             |

  Scenario: The viewer does not claim to show samples before it has connected
    When the viewer is still opening
    Then it does not describe itself as the sample study

  Scenario: Without a reachable server the owner is told the viewer is offline
    Given no server can be reached
    When the owner opens the viewer
    Then the viewer says it is offline
    And no sample library is loaded

  Scenario: The sample study opens only when the owner asks for demo mode
    Given no server can be reached
    When the owner opens the viewer in demo mode
    Then the sample study is identified as a sample

  Scenario: A branded maintenance page does not start the sample study
    Given a live server that answers every request with "a branded maintenance page"
    When the owner opens the viewer
    Then the viewer says it is offline
    And no sample library is loaded

  Scenario: Demo mode never contacts a live server
    Given the owner opens demo mode while a live server is available
    When the owner browses, searches and adds a note
    Then the live server receives no requests

  Scenario: Demo additions stay in their own space with true sizes
    Given the owner is exploring the demo
    When the owner adds a note with accented letters and emoji to one space
    Then every sample text source reports its size in bytes
    And only that space finds the new note in search

  Scenario: A quick note needs no title
    Given the owner is exploring the demo
    When the owner opens the form for a new note
    Then only the note text is required
    When the owner saves a note without a title
    Then the library lists the note under its first line

  Scenario: A demo review decision is recorded once
    Given the owner is exploring the demo
    When the owner decides a waiting review with a reason
    Then the reason appears in the activity history
    And a second or unoffered decision is refused without changing the first

  Scenario: A review can be decided without a reason
    Given the owner is exploring the demo
    Then no option is chosen for the owner on a waiting review
    When the owner decides a waiting review without a reason
    Then the activity history describes the decision
    And the decision shows no reason of its own

  Scenario: A failed job is retried with one click
    Given the owner is exploring the demo
    Then a failed job offers a retry button and asks for no reason
    When the owner retries the failed job
    Then the job is queued and the activity history names it

  Scenario: Replies from before sign-out are discarded
    Given the owner is signed in to a live server
    And a library request is waiting for its reply
    When the owner signs out before the reply arrives
    Then the late reply is discarded

  Scenario: Signing out of an expired session still signs the owner out
    Given the owner is signed in to a live server
    And a library request is waiting for its reply
    When the owner signs out after the session has already expired
    Then the owner is signed out
    And the viewer forgets the session's write protection
    And the late reply is discarded

  Scenario: An ended session refused with a sign-in page still signs the owner out
    Given the owner is signed in to a live server
    And a library request is waiting for its reply
    When the owner signs out and the server answers with a sign-in page for the ended session
    Then the owner is signed out
    And the viewer forgets the session's write protection
    And the late reply is discarded

  Scenario Outline: A sign-out that meets <failure> is not reported as done
    Given the owner is signed in to a live server
    When the owner tries to sign out and meets <failure>
    Then the owner is told the sign-out did not happen

    Examples:
      | failure                       |
      | "a server error"              |
      | "a lost connection"           |
      | "a rejected write protection" |

  Scenario: An old session's write protection is never reused
    Given the owner is signed in while the server delays its write protection
    When a new session starts before the old protection arrives
    And the owner saves a note
    Then the note carries only the new session's protection

  Scenario Outline: A search that <ending> is reported as <report>
    Given the owner is signed in to a live server
    When a slow search <ending>
    Then the viewer reports <report>

    Examples:
      | ending                        | report           |
      | "gets no answer in time"      | "a timeout"      |
      | "is cancelled by the owner"   | "a cancellation" |

  Scenario: A search excerpt is shown without its protective wrapper
    Given a source that contains instructions and imitation closing markers
    When its excerpt appears in search results
    Then the reader sees exactly the source's own words

  Scenario Outline: An excerpt whose wrapper is <flaw> is shown in full
    Given an excerpt whose wrapper is <flaw>
    When its excerpt appears in search results
    Then every character remains visible

    Examples:
      | flaw                          |
      | "cut short"                   |
      | "followed by extra text"      |
      | "for a different source"      |
      | "closed by a colliding mark"  |
      | "missing its opening line"    |

  Scenario: Titles and entity names are shown word for word
    Given a title and an entity description that look like wrapped excerpts
    When they appear in search results
    Then both are shown word for word

  Scenario: Every supported kind of file can be uploaded
    Given the owner is signed in to a live server
    When the owner uploads PDF, PNG, JPEG, WebP, Markdown and plain text files
    Then the server receives each original unchanged

  Scenario Outline: A file that is <problem> is refused before upload
    Given the owner is signed in to a live server
    When the owner tries to upload a file that is <problem>
    Then the owner is told <guidance>
    And nothing is sent to the server

    Examples:
      | problem           | guidance             |
      | "empty"           | "is empty"           |
      | "over 10 MiB"     | "10 MiB limit"       |
      | "an SVG image"    | "Unsupported file"   |
      | "mislabelled"     | "mismatched type"    |
      | "oddly named"     | "simple filename"    |

  Scenario: Sample originals are previewed only when that is safe
    Given the owner is exploring the demo
    When the owner uploads a PDF, a picture and a web page
    Then only the PDF and the picture offer a preview
    And each original downloads unchanged

  Scenario: Connection setup instructions are readable before signing in
    When a visitor opens connection setup before signing in
    Then the address to connect to is shown without a trailing slash
    And no secret is shown
    And private connections and space IDs are hidden

  Scenario: The owner changes a connection's grants and revokes access
    Given the owner is exploring the demo
    When the owner grants Read on one space and leaves the other space out
    Then only that space has a stored grant for the connection
    When the owner revokes that connection
    Then the connection remains listed as revoked and its grants cannot be changed

  Scenario Outline: Connection setup gives <client> its own steps
    When a visitor chooses <client> on connection setup
    Then the steps for <client> are shown

    Examples:
      | client                  |
      | "ChatGPT"               |
      | "Claude"                |
      | "a command line client" |
      | "Clubhouse"             |

  Scenario: The portal draws no heavy stripe down the left of its content
    When every portal stylesheet is inspected
    Then none draws a thick left-hand accent stripe
