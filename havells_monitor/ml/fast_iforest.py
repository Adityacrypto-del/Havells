"""Low-latency scoring for a fitted scikit-learn IsolationForest.

``IsolationForest.score_samples`` dispatches one joblib task per tree (~0.5 s per call with 300
trees, independent of batch size) - fine offline, too slow for one window at a time. This walks the
SAME fitted trees with vectorised numpy and reproduces sklearn's formula exactly:

    depth(x) = sum_trees [ path_length(leaf) + c(n_samples(leaf)) - 1 ]
    score_samples(x) = -2 ** ( -depth(x) / (n_trees * c(max_samples)) )

It relies on fitted attributes of scikit-learn >= 1.5 and falls back to ``score_samples`` when they
are missing. ``tests/test_ml_module2.py`` checks exact equality with scikit-learn.
"""
from __future__ import annotations

import numpy as np
from sklearn.ensemble import IsolationForest
from sklearn.ensemble._iforest import _average_path_length


class FastIsolationForestScorer:
    def __init__(self, model: IsolationForest) -> None:
        self.model = model
        try:
            self.trees = [(t.tree_.children_left, t.tree_.children_right, t.tree_.feature, t.tree_.threshold)
                          for t in model.estimators_]
            self.dpl = list(model._decision_path_lengths)
            self.apl = list(model._average_path_length_per_tree)
            self.features = list(model.estimators_features_)
            self.subsample = model._max_features != model.n_features_in_
            self.denom = len(model.estimators_) * float(_average_path_length([model._max_samples])[0])
            # plain-Python copies for the single-window path (one traversal per tree, no numpy call overhead)
            self.py_trees = [(l.tolist(), r.tolist(), f.tolist(), t.tolist(), (d + a - 1.0).tolist(),
                              fi.tolist() if self.subsample else None)
                             for (l, r, f, t), d, a, fi in zip(self.trees, self.dpl, self.apl, self.features)]
            self.ok = True
        except AttributeError:
            self.ok = False

    def score_samples(self, X: np.ndarray) -> np.ndarray:
        if not self.ok:
            return self.model.score_samples(X)
        X = np.asarray(X, dtype=np.float32)
        n = X.shape[0]
        if n == 1:
            row = X[0].tolist()
            total = 0.0
            for left, right, feat, thr, leaf_depth, fidx in self.py_trees:
                xs = [row[i] for i in fidx] if fidx is not None else row
                node = 0
                while left[node] != -1:
                    node = left[node] if xs[feat[node]] <= thr[node] else right[node]
                total += leaf_depth[node]
            return np.array([-(2.0 ** (-total / self.denom)) if self.denom else -1.0])
        depths = np.zeros(n)
        rows = np.arange(n)
        for (left, right, feat, thr), dpl, apl, fidx in zip(self.trees, self.dpl, self.apl, self.features):
            Xs = X[:, fidx] if self.subsample else X
            node = np.zeros(n, dtype=np.intp)
            active = left[node] != -1
            while active.any():
                nd = node[active]
                go_left = Xs[rows[active], feat[nd]] <= thr[nd]
                node[active] = np.where(go_left, left[nd], right[nd])
                active = left[node] != -1
            depths += dpl[node] + apl[node] - 1.0
        if self.denom == 0:
            return -np.ones(n)
        return -(2.0 ** (-depths / self.denom))
