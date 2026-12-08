import { Routes } from '@angular/router';

export const OIC_ROUTES: Routes = [
  {
    path: '',
    loadComponent: () => import('./oic-tab/oic-tab.page').then((m) => m.OicTabPage),
    children: [
      { path: 'home', loadComponent: () => import('../shared/home/home.page').then((m) => m.HomePage) },
      { path: 'roster', loadComponent: () => import('../shared/roster/roster.page').then((m) => m.RosterPage) },
      { path: 'scan', loadComponent: () => import('./scan/scan.page').then((m) => m.ScanPage) },
      { path: 'profile', loadComponent: () => import('../shared/profile/profile.page').then((m) => m.ProfilePage) },
      { path: 'requests', loadComponent: () => import('../shared/requests/requests.page').then((m) => m.RequestsPage) },
      { path: 'visitors', loadComponent: () => import('../shared/visitors/visitors.page').then((m) => m.VisitorsPage) },
      { path: '', redirectTo: 'home', pathMatch: 'full' },
    ],
  },
];
