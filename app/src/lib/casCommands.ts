/**
 * 各内核语言的常用命令词表（识别 + 补全共用数据源）。
 * - syntax.ts 把它并进 builtins → 共享分词器按 builtin 着色（「识别」）
 * - cmComplete.ts 的 EXTRA_COMMANDS 直接引用本表 → 编辑器自动补全
 * 大写规则语言（Wolfram / FriCAS / GAP）的高亮靠 capitalized 规则，这里只服务补全。
 * 收录标准：官方文档/教科书高频内置函数，不追求完备（Wolfram 全量 5000+ 无意义）。
 */

export const KERNEL_COMMANDS: Record<string, string[]> = {
  wolfram: [
    // —— 绘图与可视化 ——
    'Plot', 'Plot3D', 'ListPlot', 'ListPlot3D', 'ListLinePlot', 'ListPointPlot3D',
    'ContourPlot', 'ContourPlot3D', 'DensityPlot', 'DensityPlot3D',
    'ParametricPlot', 'ParametricPlot3D', 'RegionPlot', 'RegionPlot3D',
    'RevolutionPlot3D', 'SphericalPlot3D', 'PolarPlot',
    'StreamPlot', 'VectorPlot', 'VectorPlot3D',
    'Graphics', 'Graphics3D', 'GraphicsRow', 'GraphicsColumn', 'GraphicsGrid',
    'Show', 'Legended', 'PlotLegends', 'PlotRange', 'PlotStyle', 'PlotPoints', 'PlotLabel',
    'AxesLabel', 'ColorFunction', 'Epilog', 'Frame', 'AspectRatio', 'ImageSize',
    'Text', 'Style', 'Labeled', 'Tooltip', 'Rasterize', 'Export', 'Import',
    'MatrixPlot', 'ArrayPlot', 'Histogram', 'PieChart', 'BarChart',
    // —— 初等与特殊函数 ——
    'Sin', 'Cos', 'Tan', 'ArcSin', 'ArcCos', 'ArcTan',
    'Sinh', 'Cosh', 'Tanh', 'ArcSinh', 'ArcCosh', 'ArcTanh',
    'Exp', 'Log', 'Log2', 'Log10', 'Sqrt', 'Abs', 'Arg', 'Conjugate', 'Re', 'Im', 'Sign',
    'Mod', 'Quotient', 'GCD', 'LCM', 'Factorial', 'Binomial', 'Fibonacci',
    'Gamma', 'LogGamma', 'Erf', 'Beta', 'Zeta', 'BesselJ', 'BesselI',
    'LegendreP', 'ChebyshevT', 'ChebyshevU', 'HermiteH',
    // —— 微积分与方程 ——
    'D', 'Derivative', 'Integrate', 'NIntegrate', 'DSolve', 'NDSolve',
    'Sum', 'Product', 'NSum', 'Limit', 'Series', 'SeriesCoefficient', 'Residue',
    'Solve', 'NSolve', 'Reduce', 'FindRoot', 'FindInstance', 'Eliminate',
    'InverseFunction', 'Root', 'ToRadicals', 'GroebnerBasis',
    // —— 线性代数与数组 ——
    'Dot', 'Cross', 'Norm', 'Normalize', 'Total', 'Transpose', 'ConjugateTranspose',
    'Det', 'Inverse', 'PseudoInverse', 'Tr', 'MatrixPower', 'MatrixRank',
    'Eigenvalues', 'Eigenvectors', 'Eigensystem', 'SingularValueDecomposition',
    'QRDecomposition', 'CholeskyDecomposition', 'SchurDecomposition', 'JordanDecomposition',
    'RowReduce', 'LeastSquares', 'LinearSolve', 'NullSpace',
    'KroneckerProduct', 'Outer', 'Inner', 'Diagonal', 'DiagonalMatrix',
    'IdentityMatrix', 'ConstantArray', 'SparseArray', 'Array', 'ArrayReshape', 'Band',
    'MatrixForm', 'Interpolation', 'ListInterpolation', 'Fit', 'FindFit',
    // —— 代数化简 ——
    'Simplify', 'FullSimplify', 'Expand', 'ExpandAll', 'Factor', 'FactorTerms',
    'Together', 'Apart', 'Cancel', 'Collect',
    'Coefficient', 'CoefficientList', 'Exponent', 'Variables',
    'PolynomialGCD', 'PolynomialLCM', 'PolynomialQuotient', 'PolynomialRemainder',
    'Resultant', 'Discriminant', 'Refine', 'PowerExpand',
    'TrigExpand', 'TrigFactor', 'TrigReduce', 'TrigToExp', 'ExpToTrig',
    'ComplexExpand', 'FunctionExpand', 'Assuming',
    // —— 列表操作 ——
    'Range', 'Part', 'Span', 'Take', 'Drop', 'Length', 'First', 'Last', 'Rest', 'Most',
    'Position', 'Append', 'Prepend', 'Insert', 'Delete', 'DeleteCases',
    'Cases', 'Count', 'Counts', 'Tally', 'Sort', 'SortBy', 'Reverse',
    'Flatten', 'Join', 'Union', 'Intersection', 'Complement',
    'Subsets', 'Permutations', 'Tuples', 'IntegerPartitions', 'Partition',
    'Split', 'Gather', 'GatherBy', 'DeleteDuplicates', 'Riffle', 'PadLeft', 'PadRight',
    'Fold', 'FoldList', 'NestWhile', 'NestWhileList',
    'Map', 'MapAt', 'MapIndexed', 'Apply', 'Scan', 'Thread',
    'Select', 'Pick', 'MemberQ', 'FreeQ', 'MatchQ',
    'Accumulate', 'Differences', 'MovingAverage', 'ListConvolve',
    // —— 规则替换与求值控制 ——
    'Which', 'Switch', 'Piecewise', 'Condition',
    'Replace', 'ReplaceAll', 'ReplaceRepeated', 'Rule', 'RuleDelayed',
    'Set', 'SetDelayed', 'Clear', 'Remove', 'Names', 'Attributes',
    'Hold', 'HoldForm', 'ReleaseHold', 'Evaluate', 'Unevaluated', 'ToExpression',
    // —— 字符串 ——
    'ToString', 'StringJoin', 'StringLength', 'StringSplit', 'StringReplace',
    'StringContainsQ', 'StringTake', 'StringRiffle', 'Characters',
    // —— 程序流程 ——
    'Print', 'Echo', 'Message', 'Throw', 'Catch', 'Check', 'Quiet', 'Sow', 'Reap',
    'Timing', 'AbsoluteTiming', 'TimeConstrained',
    // —— 数值与数论 ——
    'N', 'Chop', 'Round', 'Floor', 'Ceiling', 'IntegerPart', 'FractionalPart',
    'Clip', 'Rescale', 'Min', 'Max', 'Minimize', 'Maximize', 'FindMinimum', 'FindMaximum',
    'IntegerQ', 'EvenQ', 'OddQ', 'PrimeQ', 'Prime', 'PrimePi', 'Divisors', 'DivisorSigma',
    'EulerPhi', 'MoebiusMu', 'Rationalize', 'Numerator', 'Denominator', 'ContinuedFraction',
    'RandomInteger', 'RandomReal', 'RandomChoice', 'RandomSample', 'RandomVariate', 'PowerMod',
    // —— 统计 ——
    'Mean', 'Median', 'Commonest', 'StandardDeviation', 'Variance',
    'Covariance', 'Correlation', 'Quantile', 'Quartiles', 'InterquartileRange', 'MinMax',
    'GeometricMean', 'HarmonicMean', 'RootMeanSquare', 'RankedMin', 'RankedMax',
    'Expectation', 'Probability', 'PDF', 'CDF', 'InverseCDF',
    'NormalDistribution', 'UniformDistribution', 'BinomialDistribution', 'PoissonDistribution',
    // —— 数据结构 ——
    'Association', 'Keys', 'Values', 'Key', 'Lookup', 'Normal', 'GroupBy', 'Merge',
    // —— 常用符号常量 ——
    'Pi', 'E', 'Infinity', 'Indeterminate', 'Automatic', 'All', 'None', 'Missing', 'Nothing',
  ],
  sagemath: [
    // —— 图形 ——
    'var', 'plot', 'plot3d', 'parametric_plot', 'parametric_plot3d', 'contour_plot',
    'density_plot', 'implicit_plot', 'implicit_plot3d', 'streamline_plot',
    'line', 'points', 'point', 'polygon', 'circle', 'disk', 'text', 'arrow', 'show', 'animate',
    // —— 符号运算 ——
    'diff', 'integrate', 'limit', 'taylor', 'sum', 'product', 'find_root',
    'solve', 'desolve', 'laplace', 'inverse_laplace',
    'factor', 'expand', 'simplify', 'full_simplify', 'radical_simplify',
    'trig_simplify', 'log_simplify', 'partial_fraction',
    'jacobian', 'gradient', 'curl', 'divergence', 'laplacian',
    // —— 线性代数 ——
    'matrix', 'vector', 'identity_matrix', 'zero_matrix', 'block_matrix',
    'random_matrix', 'diagonal_matrix', 'elementary_matrix',
    // —— 数论与组合 ——
    'QQ', 'ZZ', 'RR', 'CC', 'QQbar', 'GF', 'FiniteField', 'Zmod', 'Integers',
    'PolynomialRing', 'NumberField', 'QuadraticField', 'CyclotomicField', 'Ideal',
    'is_prime', 'next_prime', 'previous_prime', 'divisors', 'euler_phi',
    'moebius', 'sigma', 'number_of_divisors', 'prime_pi', 'prime_range', 'Primes',
    'gcd', 'lcm', 'xgcd', 'inverse_mod', 'power_mod', 'primitive_root', 'crt', 'CRT',
    'binomial', 'factorial', 'multinomial', 'fibonacci',
    'stirling_number1', 'stirling_number2', 'bell_number', 'catalan_number',
    'Permutations', 'Combinations', 'Arrangements', 'Subsets',
    // —— 数值 ——
    'numerical_integral', 'find_fit', 'find_local_minimum', 'find_local_maximum',
    'n', 'N', 'round', 'floor', 'ceil', 'abs', 'sqrt', 'exp', 'log', 'sin', 'cos', 'tan',
    'mean', 'median', 'variance', 'std', 'histogram',
  ],
  magma: [
    // —— 群论 ——
    'Sym', 'Alt', 'SymmetricGroup', 'AlternatingGroup', 'DihedralGroup', 'CyclicGroup',
    'AbelianGroup', 'ElementaryAbelianGroup', 'PermutationGroup',
    'DirectProduct', 'SemidirectProduct', 'WreathProduct',
    'Order', 'Index', 'Degree', 'Exponent',
    'IsAbelian', 'IsCyclic', 'IsSolvable', 'IsSoluble', 'IsNilpotent', 'IsSimple', 'IsPerfect', 'IsPGroup',
    'Centralizer', 'Normalizer', 'Centre', 'Center', 'CommutatorSubgroup', 'DerivedSubgroup',
    'FittingSubgroup', 'FrattiniSubgroup', 'Socle', 'SylowSubgroup', 'HallSubgroup',
    'Stabilizer', 'Orbit', 'IsTransitive', 'IsPrimitive', 'TransitiveGroup', 'PrimitiveGroup',
    'AutomorphismGroup', 'CharacterTable',
    // —— 线性代数 ——
    'Matrix', 'MatrixRing', 'IdentityMatrix', 'ZeroMatrix', 'DiagonalMatrix', 'ScalarMatrix',
    'Transpose', 'Trace', 'Determinant', 'Rank', 'Nullspace', 'EchelonForm',
    'Eigenvalues', 'Eigenvectors', 'CharacteristicPolynomial', 'MinimalPolynomial',
    'GL', 'SL', 'Sp', 'GO', 'GU', 'SU', 'Hom',
    // —— 数论 ——
    'Factorization', 'Divisors', 'EulerPhi', 'MoebiusMu', 'IsPrime', 'IsSquare',
    'NextPrime', 'PreviousPrime', 'RandomPrime', 'Gcd', 'Lcm', 'Factorial', 'Binomial',
    'Fibonacci', 'Sqrt', 'Modexp', 'InverseMod', 'Intseq', 'Seqint',
    // —— 多项式与代数 ——
    'PolynomialRing', 'Ideal', 'GroebnerBasis', 'Evaluate',
    'Coefficients', 'Monomials', 'Terms', 'LeadingCoefficient', 'LeadingTerm',
    'LeadingMonomial', 'TotalDegree', 'Resultant', 'Discriminant', 'Derivative',
    'Roots', 'Characteristic', 'DefiningPolynomial', 'Norm', 'GF', 'ChangeRing',
    // —— 李理论与根系 ——
    'LieAlgebra', 'RootSystem', 'CartanMatrix', 'RootDatum', 'CoxeterGroup',
    // —— 其他 ——
    'func', 'hom', 'map', 'print', 'printf', 'load', 'reload', 'save', 'SetSeed',
  ],
  gap: [
    // —— 群构造 ——
    'Group', 'SymmetricGroup', 'AlternatingGroup', 'DihedralGroup', 'CyclicGroup',
    'AbelianGroup', 'ElementaryAbelianGroup', 'DirectProduct', 'SemidirectProduct', 'WreathProduct',
    'Subgroup', 'NormalClosure', 'ConjugacyClass', 'ConjugacyClasses',
    'PermutationGroup', 'TransitiveGroup', 'PrimitiveGroup', 'SmallGroup', 'PerfectGroup',
    // —— 群性质与运算 ——
    'Order', 'Size', 'Index', 'Exponent', 'Degree',
    'IsAbelian', 'IsCyclic', 'IsSolvable', 'IsNilpotent', 'IsSimple', 'IsPerfect', 'IsPGroup',
    'IsSubgroup', 'IsNormal', 'IsTransitive', 'IsPrimitive', 'IsConjugate',
    'Centralizer', 'Normalizer', 'Centre', 'Center', 'CommutatorSubgroup', 'DerivedSubgroup',
    'FittingSubgroup', 'FrattiniSubgroup', 'Socle', 'SylowSubgroup', 'HallSubgroup',
    'Stabilizer', 'Orbit', 'Orbits', 'MovedPoints', 'NrMovedPoints', 'Action', 'RepresentativeAction',
    'AutomorphismGroup', 'IdGroup', 'StructureDescription', 'AbelianInvariants',
    'NumberSmallGroups', 'AllSmallGroups', 'SchurMultiplier',
    // —— 特征标 ——
    'CharacterTable', 'Irr', 'CharacterDegrees',
    // —— 李代数与根系 ——
    'SimpleLieAlgebra', 'LieAlgebra', 'RootSystem', 'CartanMatrix', 'WeylGroup', 'WeylGroupAsPermGroup',
    'PositiveRoots', 'NegativeRoots', 'SimpleRoots', 'SimpleSystem', 'CartanSubalgebra', 'KillingForm',
    // —— 线性代数 ——
    'NullspaceMat', 'RankMat', 'DeterminantMat', 'InverseMat', 'TransposedMat',
    'IdentityMat', 'NullMat', 'DiagonalMat', 'BlockMatrix', 'KroneckerProduct',
    'Eigenvalues', 'EigenvectorsMat', 'CharacteristicPolynomial', 'MinimalPolynomial',
    'SemiEchelonMat', 'TriangulizedMat', 'SolutionMat',
    // —— 数论 ——
    'Factors', 'DivisorsInt', 'Sigma', 'Phi', 'MoebiusMu', 'IsPrimeInt',
    'NextPrimeInt', 'PrevPrimeInt', 'PrimitiveRootMod', 'Jacobi', 'Legendre', 'RootInt',
    // —— 组合 ——
    'Factorial', 'Binomial', 'Combinations', 'Arrangements', 'NrCombinations', 'NrArrangements',
    'PermutationsList', 'Derangements', 'Partitions', 'NrPartitions', 'Stirling1', 'Stirling2',
    'Fibonacci', 'Lucas',
    // —— 列表与编程 ——
    'List', 'Set', 'Filtered', 'Flat', 'ListX', 'Enumerator', 'Iterator', 'Concatenation',
    'SortedList', 'Sort', 'Reversed', 'First', 'Last', 'Length', 'Position', 'Add', 'Append',
    'Remove', 'Intersection', 'Union', 'Difference', 'Cartesian', 'Tuples', 'Collected',
    'ForAll', 'Exists', 'Sum', 'Product', 'Print', 'Display',
    'Int', 'String', 'LogTo', 'Read', 'ReadAsFunction',
    'CallFuncList', 'ApplyFunc', 'Perform', 'Ignored', 'InfoLevel', 'SetInfoLevel',
    'Random', 'RandomList', 'PseudoRandom', 'Reset',
    'EvalString', 'ValueGlobal', 'IsBound', 'Unbind', 'NamesGVars',
    'TraceMethods', 'UntraceAllMethods', 'UntraceMethods', 'Runtime', 'NanosecondsSinceEpoch',
  ],
  fricas: [
    // —— 微积分与方程 ——
    'integrate', 'differentiate', 'D', 'solve', 'radicalSolve', 'positiveSolve', 'taylor',
    'laurent', 'puiseux', 'series', 'limit', 'eval', 'subst',
    // —— 代数 ——
    'factor', 'expand', 'simplify', 'complexNormalize', 'normalize', 'gcd', 'lcm',
    'partialFraction', 'continuedFraction', 'resultant', 'discriminant',
    // —— 矩阵与向量 ——
    'matrix', 'vector', 'determinant', 'inverse', 'transpose', 'nullSpace', 'rank', 'nullity',
    'rowEchelon', 'diagonalMatrix', 'identityMatrix', 'horizConcat', 'vertConcat', 'subMatrix',
    'nrows', 'ncols', 'charpol', 'minpol', 'eigenvalues', 'eigenvector', 'eigenvectors',
    'particularSolution',
    // —— 列表操作 ——
    'map', 'reduce', 'select', 'sort', 'reverse', 'concat', 'delete', 'insert',
    'first', 'rest', 'last', 'elt', 'member?', 'empty?', 'indices', 'entries',
    'construct', 'copy', 'split', 'merge', 'setelt!', 'fill!',
    // —— 其他 ——
    'draw', 'groebner', 'zero', 'one', 'binomial', 'fibonacci',
    'numerator', 'denominator', 'coerce', 'retract', 'retractIfCan', 'prime?', 'nextPrime',
    'prevPrime', 'factorial', 'random', 'latex', 'output', 'display',
  ],
  python: [
    // —— math 模块（模拟内核自动导入 from math import *）——
    'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2',
    'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh',
    'exp', 'log', 'log2', 'log10', 'sqrt', 'isqrt', 'hypot', 'pow',
    'fabs', 'floor', 'ceil', 'trunc', 'fmod', 'gcd', 'lcm',
    'factorial', 'comb', 'perm', 'dist', 'prod', 'fsum',
    'degrees', 'radians', 'pi', 'e', 'tau', 'inf', 'nan',
    // —— 数值与迭代常用 ——
    'input', 'eval', 'exec', 'compile', 'globals', 'locals', 'vars', 'dir',
    'getattr', 'setattr', 'hasattr', 'isinstance', 'type',
    'sorted', 'reversed', 'any', 'all', 'next', 'iter',
    'round', 'divmod', 'complex', 'bool', 'bytes', 'chr', 'ord',
    'format', 'join', 'split', 'strip', 'append', 'math',
  ],
  octave: [
    // —— 矩阵构造与运算 ——
    'zeros', 'ones', 'eye', 'rand', 'randn', 'magic', 'hilb', 'invhilb', 'toeplitz',
    'size', 'length', 'numel', 'ndims', 'rows', 'columns', 'find', 'nnz', 'nonzeros',
    'reshape', 'repmat', 'cat', 'horzcat', 'vertcat', 'permute', 'ipermute', 'squeeze',
    'transpose', 'ctranspose', 'flipud', 'fliplr', 'rot90', 'tril', 'triu', 'diag',
    'inv', 'pinv', 'det', 'rank', 'trace', 'norm', 'cond', 'rcond', 'expm',
    'lu', 'qr', 'chol', 'svd', 'eig', 'eigs', 'svds', 'hess', 'schur', 'qz',
    'null', 'orth', 'colspace', 'rref', 'luupdate',
    // —— 数值计算 ——
    'fsolve', 'fzero', 'fminbnd', 'fminunc', 'fminsearch', 'optimset',
    'quad', 'quadl', 'quadgk', 'integral', 'trapz', 'cumtrapz',
    'ode45', 'ode23', 'ode113', 'ode15s', 'lsode', 'odeget', 'odeset',
    'diff', 'gradient', 'del2', 'cumsum', 'cumprod', 'polyfit', 'polyval', 'roots', 'conv', 'deconv',
    'interp1', 'interp2', 'spline', 'pchip', 'meshgrid', 'ndgrid',
    // —— 绘图 ——
    'plot', 'fplot', 'ezplot', 'plot3', 'mesh', 'surf', 'surfl', 'contour', 'contourf',
    'pcolor', 'quiver', 'streamline', 'loglog', 'semilogx', 'semilogy',
    'figure', 'subplot', 'hold', 'grid', 'box', 'legend', 'colorbar',
    'title', 'xlabel', 'ylabel', 'zlabel', 'xlim', 'ylim', 'axis', 'colormap',
    'print', 'saveas', 'gcf', 'gca', 'clf', 'cla', 'close',
    // —— 字符串与 IO ——
    'disp', 'fprintf', 'sprintf', 'printf', 'input', 'fscanf', 'sscanf',
    'num2str', 'str2num', 'int2str', 'mat2str', 'strcmp', 'strncmp', 'strcat', 'strfind',
    'load', 'save', 'fopen', 'fclose', 'fread', 'fwrite', 'dlmread', 'dlmwrite', 'csvread', 'csvwrite',
    // —— 编程 ——
    'error', 'warning', 'nargin', 'nargout', 'varargin', 'varargout',
    'isequal', 'isempty', 'isnan', 'isinf', 'isfinite', 'isprime', 'isreal', 'isscalar', 'isvector', 'ismatrix',
    'cell', 'struct', 'fieldnames', 'getfield', 'setfield', 'rmfield', 'num2cell', 'mat2cell', 'cell2mat',
    'tic', 'toc', 'etime', 'pause', 'clock', 'date', 'now',
  ],
  singular: [
    // —— 理想与标准基 ——
    'std', 'slimgb', 'groebner', 'fglm', 'stdhilb', 'facstd', 'interred', 'reduce',
    'eliminate', 'syz', 'lift', 'liftstd', 'division', 'intersect', 'quotient',
    // —— 理想性质 ——
    'dim', 'mult', 'vdim', 'degree', 'hilb', 'regularity',
    'primdecGTZ', 'primdecSY', 'minAssGTZ', 'minAssChar', 'radical', 'eqhull',
    // —— 多项式操作 ——
    'jacob', 'diff', 'subst', 'lead', 'leadcoef', 'leadexp', 'leadmonom',
    'factorize', 'gcd', 'content', 'cleardenom', 'jet', 'kbase', 'koszul',
    'maxideal', 'minor', 'homog', 'dehomog', 'preimage',
    // —— 矩阵与模 ——
    'ncols', 'nrows', 'nvars', 'betti', 'freemodule', 'sres', 'lres', 'mres', 'nres', 'res',
    'transpose', 'wedge', 'trace', 'det', 'bareiss',
    // —— 环与工具 ——
    'rvar', 'par', 'ordstr', 'charstr', 'varstr', 'execute', 'kill', 'LIB',
  ],
}
