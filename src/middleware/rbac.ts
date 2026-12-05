import { Request, Response, NextFunction } from 'express';
import { Role } from '../types';

// Usage: router.get('/settings', requireAuth, requireRole('OWNER'), handler)
//   or:  router.post('/invite', requireAuth, requireRole(['SUPER_ADMIN', 'OWNER']), handler)
export function requireRole(
  ...roles: Role[]
): (req: Request, res: Response, next: NextFunction) => any;
export function requireRole(
  roles: Role[]
): (req: Request, res: Response, next: NextFunction) => any;
export function requireRole(...roles: (Role | Role[])[]) {
  const allowedRoles = (Array.isArray(roles[0]) ? roles[0] : roles) as Role[];
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (req.user.role === 'SUPER_ADMIN') {
      return next();
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
    }
    next();
  };
}
