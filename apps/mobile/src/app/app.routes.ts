import { Routes } from '@angular/router';
import { Role } from './attributes/role';
import { roleChildGuard, roleGuard } from './guards/role.guard';

const STUDENT: Role[] = ['STUDENT'];
const OIC: Role[] = ['OIC'];
const ANY: Role[] = ['STUDENT', 'OIC'];

export const routes: Routes = [
  { path: '', redirectTo: 'login', pathMatch: 'full' },
  {
    path: 'login',
    loadComponent: () => import('./pages/login/login.page').then((m) => m.LoginPage),
  },
  {
    path: 'unlock',
    loadComponent: () => import('./pages/unlock/unlock.page').then((m) => m.UnlockPage),
  },

  // separate lazy-loaded trees per role
  {
    path: 'student',
    canActivate: [roleGuard(STUDENT)],
    canActivateChild: [roleChildGuard(STUDENT)],
    loadChildren: () => import('./pages/student/student.routes').then((m) => m.STUDENT_ROUTES),
  },
  {
    path: 'oic',
    canActivate: [roleGuard(OIC)],
    canActivateChild: [roleChildGuard(OIC)],
    loadChildren: () => import('./pages/oic/oic.routes').then((m) => m.OIC_ROUTES),
  },

  // pushed pages (tab bar hidden)
  {
    path: 'shift/:id',
    canActivate: [roleGuard(ANY)],
    loadComponent: () =>
      import('./pages/shared/shift-detail/shift-detail.page').then((m) => m.ShiftDetailPage),
  },
  {
    path: 'profile',
    canActivate: [roleGuard(ANY)],
    loadComponent: () =>
      import('./pages/shared/profile/profile.page').then((m) => m.ProfilePage),
  },
  {
    path: 'visitors',
    canActivate: [roleGuard(ANY)],
    loadComponent: () =>
      import('./pages/shared/visitors/visitors.page').then((m) => m.VisitorsPage),
  },
  {
    path: 'visitor-new',
    canActivate: [roleGuard(ANY)],
    loadComponent: () =>
      import('./pages/shared/visitor-new/visitor-new.page').then((m) => m.VisitorNewPage),
  },

  {
    path: 'my-qr',
    canActivate: [roleGuard(STUDENT)],
    loadComponent: () => import('./pages/student/my-qr/my-qr.page').then((m) => m.MyQrPage),
  },
  {
    path: 'request-new',
    canActivate: [roleGuard(STUDENT)],
    loadComponent: () =>
      import('./pages/student/request-new/request-new.page').then((m) => m.RequestNewPage),
  },

  {
    path: 'scan',
    canActivate: [roleGuard(OIC)],
    loadComponent: () => import('./pages/oic/scan/scan.page').then((m) => m.ScanPage),
  },
  {
    path: 'messages',
    canActivate: [roleGuard(ANY)],
    loadComponent: () =>
      import('./pages/shared/messages/messages.page').then((m) => m.MessagesPage),
  },
  { path: '**', redirectTo: 'login' },
];
