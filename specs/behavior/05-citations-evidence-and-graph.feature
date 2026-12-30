Feature: Citations, evidence and graph
  Readers can verify quotations, inspect their surrounding text and trace visible relationships.

  Background:
    Given a reader can open one library but not the owner's other private library

  Scenario Outline: Citation verification preserves the words and numbers
    Given an accessible station log records "The pump delivered 24 liters."
    When the reader verifies <quotation> against the station log
    Then the citation is <outcome>

    Examples:
      | quotation                       | outcome  |
      | "The pump delivered 24 liters." | valid    |
      | "The pump delivered 42 liters." | rejected |
      | "The pump consumed 24 liters."  | rejected |

  Scenario: Whitespace normalization preserves a verbatim citation
    Given the station log splits a quotation across lines with extra spaces
    When the reader verifies "The pump delivered 24 liters." against the station log
    Then the citation is valid

  Scenario: Unavailable sources cannot verify a quote
    Given a log in the other library records "The pump delivered 24 liters."
    When the reader verifies the same quote against that log and a missing log
    Then both citations are rejected with the same source-unavailable reason

  Scenario: Supporting quotations include surrounding source text
    Given a claim cites a pump reading between a lead-in and a follow-up observation
    When the reader requests evidence for "pump reading"
    Then the supporting claim includes its verbatim quote
    And the lead-in, quote and follow-up are together inside untrusted-data boundaries

  Scenario: Evidence includes context around the cited occurrence of a repeated quote
    Given a claim cites the second of two identical pump readings in the station log
    When the reader with source access requests evidence for "pump reading"
    Then the evidence shows the second reading with its own surrounding text inside untrusted-data boundaries
    And the first reading's surrounding text is absent

  Scenario: Evidence for a reader without source access contains only the cited quotation
    Given a claim cites a pump reading between a lead-in and a follow-up observation
    When a reader without source access requests evidence for "pump reading"
    Then the supporting claim includes its verbatim quote
    And only the verbatim quote appears inside untrusted-data boundaries
    And the lead-in and follow-up are absent from the evidence response

  Scenario: Evidence distinguishes a disputed claim from an ordinary supporting claim
    Given two claims give conflicting pump readings
    When the reader requests evidence for "pump reading"
    Then both claims are returned and the contesting claim is explicitly flagged as disputed

  Scenario: A query locates a bounded passage inside a long document
    Given a long log mentions the pump repeatedly before giving a unique calibration reading
    When the reader requests a bounded passage matching the calibration query
    Then the excerpt contains the matching reading and surrounding text on both sides
    And the excerpt omits the opening and closing of the log
    And the whole excerpt is inside untrusted-data boundaries

  Scenario: A literal quote locates the passage even when a query points elsewhere
    Given a long log mentions the pump repeatedly before giving a unique calibration reading
    When the reader requests a bounded passage by literal quote with a competing query
    Then the excerpt contains the matching reading and surrounding text on both sides
    And the excerpt omits the opening and closing of the log
    And the whole excerpt is inside untrusted-data boundaries

  Scenario: Entity lookup exposes only relationships in the library
    Given a relay has incoming and outgoing connections and more connections in the other library
    When the reader looks up "Relay"
    Then the relay has its two typed relationships
    And the other library's node and links are absent from the response

  Scenario: A reader can follow directed relationships across multiple hops
    Given a relay has incoming and outgoing connections and more connections in the other library
    When the reader follows connections from the station through the relay to the depot
    Then each step identifies the direction and type of its visible connections
    And the other library's node and links are absent from the response

  Scenario: The library graph omits nodes and edges from other libraries
    Given a relay has incoming and outgoing connections and more connections in the other library
    When the reader opens the library graph
    Then the graph contains the station, relay and depot with their typed relationships
    And the other library's node and links are absent from the response

  Scenario: An instruction in a long log stays inside its passage boundaries
    Given a long log mentions the pump repeatedly before giving a unique calibration reading
    When the reader requests a bounded passage matching the calibration query
    Then the log's embedded instruction is inside the excerpt's untrusted-data boundaries
