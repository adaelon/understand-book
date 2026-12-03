Teaching review calibration examples.
Revision: teaching-review-examples.v3.

These historical examples calibrate how to separate blocking `findings` from non-blocking `improvements`. Never quote them as current `answer_quotes`, sources, or learner evidence.

1. **Interactive speedup page (`revise` for mislabeling + `improvements` for layout/defaults):** A page teaches how a 3x model speedup affects total task time using sliders and before/after bars.
   - *Blocking `findings` (`revise`):* A preset labeled "Tools & waiting (40.14s)" actually bundles 39.92s of later model calls. Mislabeling the object changes the comparison scope and must be fixed before delivery.
   - *Non-blocking `improvements` (can accompany `accept` once the label is fixed):* Moving the comparison bars closer to the sliders to reduce cross-screen memory load, adding an illustrative `45s + 15s` preset where local vs overall speedup visibly diverges (alongside the real `99.7%` ratio), or visually distinguishing saved time from active execution track. Do not reject valid math merely because a default ratio is close to `100%` or because prose precedes a chart.

2. **Complete long derivation (`accept` with empty `findings` and `improvements`):** A learner asks for a full least-squares derivation of simple linear regression with intercept, centering, completing the square, numerical check `(1,2),(2,2),(3,4)`, and degenerate constant-`x` case. When every algebraic link, global-minimum argument, numerical check, and boundary case is explicitly connected, `accept`—never penalize length, formula density, or lack of interactive widgets. Conversely, skipping completing the square with "by rearrangement `b* = B/A`" omits a requested derivation step and requires `unresolved` + `revise` (not `improvements`).
