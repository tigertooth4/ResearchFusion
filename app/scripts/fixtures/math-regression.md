---
title: A Fixed Regression Paper for Mathematical Markdown
authors: ResearchFusion Regression Suite
---

<!-- page 1 of 3 -->

# A Fixed Regression Paper for Mathematical Markdown

## 1. A theorem and an equation

This opening paragraph must survive every normalization pass without being merged into a formula.

::: {.theorem}
**Theorem 1.1 (Energy identity).** Let $u$ be a smooth solution. Then the following identity holds:
$$
\frac{d}{dt} E(u(t)) + \|\nabla u(t)\|^2 = 0.
$$ {#eq:energy}
:::

The conclusion of Theorem 1.1 remains ordinary prose after the display equation.

<!-- page 2 of 3 -->

## 2. Aligned formulas and cross references

By [@eq:energy], the energy is nonincreasing. A second reference to [@eq:energy] checks stable label handling.

$$
\begin{aligned}
a_0 &= b_0 + c_0, \\
a_1 &= b_1 + c_1.
\end{aligned}
$$ {#eq:aligned}

The sentence after the aligned environment must remain visible.

\[
\int_0^1 f(x)\,dx = F(1)-F(0).
\]

This paragraph follows a Pandoc display delimiter and must not be swallowed.

<!-- page 3 of 3 -->

## 3. Inline mathematics and trailing prose

For every $x\in\mathbb R$ we have $$ x^2+y^2=z^2 $$ and this trailing sentence stays outside the display block.

The final page contains a citation [@W93], an inline matrix $[a,b]$, and enough plain prose to detect accidental content loss.
