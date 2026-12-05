# Report card: two-column page split before GLM-OCR (batch-ocr.mjs splitTwoColumns, commit abda24c)
Feature: Two-column pages are OCR'd column by column
  GLM-OCR read two-column pages straight across, interleaving lines (US 5,149,407).

  @built @sim-verified
  Scenario: A two-column text page is split at its gutter
    Given US 5,149,407 page 20 rendered at 144 dpi
    When splitTwoColumns() scans the middle 38-62% for a gutter (ink < 2%, run >= 0.6% width)
    Then it cuts at x=555 of 1114 and the left crop is one intact column  # Python port check; Node path untested on laptop (no node_modules)

  @built @sim-verified
  Scenario: Single-column pages and drawings are left whole
    Given US 5,149,407 page 1 (front page) and page 5 (drawing)
    Then no split is made

  @untested
  Scenario: Real OCR run on the Mini produces de-interleaved text
    Given job 20261205-081700-US5149407 runs after the Mini pulled abda24c
    Then the ledger-add check of the 11 previously failing sentences passes against the new .txt
