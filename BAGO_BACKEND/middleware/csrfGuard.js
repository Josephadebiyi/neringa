const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Browsers attach cookies automatically, including to cross-site form posts.
// Bearer-only clients do not rely on ambient credentials.
export function csrfGuard(allowedOrigins) {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method) || !(req.cookies?.token || req.cookies?.adminToken)) {
      return next();
    }

    let origin = req.headers.origin;
    if (!origin && req.headers.referer) {
      try {
        origin = new URL(req.headers.referer).origin;
      } catch {
        // Malformed referrers cannot establish a trusted origin.
      }
    }
    if (!origin || !allowedOrigins.has(origin)) {
      return res.status(403).json({
        success: false,
        code: 'CSRF_ORIGIN_REJECTED',
        message: 'Request origin could not be verified.',
      });
    }
    return next();
  };
}
