Feature: Search ranking and aliases
  Readers can find relevant knowledge using the names they know and judge whether it answers their question.

  Background:
    Given a reader can open one library but not the owner's other private library

  Scenario: Full-text matches are ranked and excerpts are marked as untrusted
    Given a survey report has the matching phrase in its title and body
    And a field note has the matching words and an embedded instruction only in its body
    And a claim about the survey contains an instruction and a forged closing marker
    When the reader searches for "orchard survey"
    Then the survey report ranks ahead of the field note
    And every source and claim excerpt is inside untrusted-data boundaries
    And the field note's instruction stays inside its excerpt's boundaries
    And the instruction and forged marker stay inside the claim excerpt's boundaries

  Scenario: Current facts rank ahead of superseded facts
    Given a gauge reading of 18 was replaced by a reading of 24
    When the reader searches for "gauge reading"
    Then the reading of 24 ranks ahead of the superseded reading of 18
    When the reader searches for current gauge readings only
    Then only the reading of 24 is returned

  Scenario: A date range returns the reading recorded during that period
    Given a gauge reading of 18 was replaced by a reading of 24
    When the reader searches for gauge readings during the first year
    Then only the reading of 18 is returned and it is marked superseded
    When the reader searches for gauge readings in most recent order
    Then the reading of 24 ranks ahead of the superseded reading of 18

  Scenario Outline: An alias, acronym or former name recalls the linked source
    Given the Fen Signal Station was renamed to Fen Signal Center and retains its former name and call sign
    When the reader searches for sources linked to <name>
    Then the station log is returned even though it does not use that name

    Examples:
      | name                 |
      | "Harbor Lantern"     |
      | FSC                  |
      | "Fen Signal Station" |

  Scenario: An alias in another private library cannot surface its linked source
    Given an entity in the other library has an alias and is linked to a notice there
    When the reader searches for sources linked to "Copper Heron"
    Then the other library's notice is absent from the results

  Scenario: A shared name yields all visible candidates
    Given three entities share the name Cedar and one is in the other library
    When the reader looks up "Cedar"
    Then the name is flagged as ambiguous and both visible candidates are returned

  Scenario: Opting into local hybrid search follows multiple visible links
    Given the station has a two-link route to a remote log and routes to three logs in the other library
    When the reader searches for the station's linked sources with ordinary search
    Then only the station log is returned
    When the reader opts into local hybrid search for the same sources
    Then the station log and the remote log are returned
    And the logs in the other library are absent

  Scenario: Search pages are stable within the same search and library revision
    Given three notes match "orchard survey"
    When the reader retrieves the first and second pages and repeats the second page request
    Then the pages preserve the unpaged order with no duplicates
    And the repeated request returns the same second page

  Scenario: A cursor is confined to its search scope and library revision
    Given three notes match "orchard survey"
    And the reader has a cursor for the second page
    When the reader reuses the cursor for another query and another connection
    Then both cursor requests are rejected
    When another matching note is added and the reader reuses the original cursor
    Then the stale cursor is rejected

  Scenario: Missing key terms make a query unanswerable
    Given a note records an orchard survey without mentioning a lunar calendar
    When the reader searches for "Orchard lunar calendar survey"
    Then search reports low confidence and recommends abstaining
    And the missing terms include "lunar" and "calendar"
