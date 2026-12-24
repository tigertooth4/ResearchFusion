//! v0.13.0 PaperRead 借鉴 Phase 1：双语术语/同义词扩展（无新依赖）。
//! 检索与 RAG gather 共用；只做有明确含义的数学术语组，避免泛化噪音。

/// 每组最多 6 个写法（英美拼写、连字符/空格变体、中文/英文）。
pub const TERM_GROUPS: &[&[&str]] = &[
    &["schouten 括号", "schouten bracket", "schouten-nijenhuis bracket", "schouten–nijenhuis bracket", "schouten 括號"],
    &["李代数", "lie algebra"],
    &["李超代数", "lie superalgebra", "lie super algebra"],
    &["泊松结构", "poisson structure"],
    &["泊松括号", "poisson bracket"],
    &["哈密顿", "hamiltonian"],
    &["哈密顿算子", "hamiltonian operator"],
    &["辛结构", "symplectic structure"],
    &["余切丛", "cotangent bundle"],
    &["切丛", "tangent bundle"],
    &["双向量", "bivector"],
    &["双矢量", "bivector"],
    &["局部化", "localization", "localisation"],
    &["局部上同调", "local cohomology"],
    &["融合", "fusion", "fusion rule", "fusion rules"],
    &["递推算子", "recursion operator"],
    &["守恒律", "conservation law", "conservation laws"],
    &["非交换几何", "noncommutative geometry", "non-commutative geometry"],
    &["可积", "integrable", "integrability", "可积性"],
    &["约化", "reduction"],
    &["对称性", "symmetry"],
    &["雅可比恒等式", "jacobi identity", "jacobi 恒等式"],
    &["傅里叶变换", "fourier transform"],
];

fn norm(s: &str) -> String {
    s.trim()
        .to_lowercase()
        .replace(['–', '—'], "-")
        .replace('-', " ")
}

/// 返回原查询（第一项）+ 相关术语；去重、最多 8 个。无命中/空查询原样返回。
pub fn expand_terms(query: &str) -> Vec<String> {
    let q = query.trim();
    if q.is_empty() {
        return Vec::new();
    }
    let qn = norm(q);
    let q_compact: String = qn.chars().filter(|c| !c.is_whitespace()).collect();
    let mut out: Vec<String> = vec![q.to_string()];
    for group in TERM_GROUPS {
        let hit = group.iter().any(|t| {
            let tn = norm(t);
            let tc: String = tn.chars().filter(|c| !c.is_whitespace()).collect();
            qn.contains(&tn) || tn.contains(&qn) || q_compact.contains(&tc) || tc.contains(&q_compact)
        });
        if hit {
            for t in group.iter() {
                let lower = t.to_lowercase();
                if !out.iter().any(|x| x.to_lowercase() == lower) {
                    out.push((*t).to_string());
                }
            }
        }
        if out.len() >= 8 {
            break;
        }
    }
    out.truncate(8);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schouten_bracket_expands_to_english_and_keeps_original() {
        let t = expand_terms("Schouten 括号");
        assert_eq!(t[0], "Schouten 括号");
        assert!(t.iter().any(|x| x.eq_ignore_ascii_case("Schouten bracket")));
        assert!(t.iter().any(|x| x.eq_ignore_ascii_case("Schouten-Nijenhuis bracket")));
    }

    #[test]
    fn unknown_query_not_polluted() {
        assert_eq!(expand_terms("量子反常消除"), vec!["量子反常消除".to_string()]);
        assert!(expand_terms("   ").is_empty());
    }

    #[test]
    fn case_punctuation_and_duplicates_are_stable() {
        let t = expand_terms("POISSON–BRACKET");
        assert!(t.iter().any(|x| x.eq_ignore_ascii_case("poisson bracket")));

        let t2 = expand_terms("bivector 双向量");
        assert!(t2.iter().any(|x| x == "bivector"));
        let lower: Vec<String> = t2.iter().map(|x| x.to_lowercase()).collect();
        let mut dedup = lower.clone();
        dedup.sort();
        dedup.dedup();
        assert_eq!(dedup.len(), lower.len());
    }
}
