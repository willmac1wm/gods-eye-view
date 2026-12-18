- Show a flight level on followed aircraft readouts only when aircraft heights
  are pressure altitudes. Adds `src/data/flightLevelRule.js` (exported as
  `./data/flight-level-rule`) so callers can declare when heights are pressure
  altitudes (`setFlightLevelRule`) and observe flips
  (`noteFlightLevelRuleChange`, `onFlightLevelRuleChange`); without a rule,
  behavior is unchanged (ported from upstream #2511).
