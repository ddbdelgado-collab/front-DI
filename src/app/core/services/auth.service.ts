import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Observable, of } from 'rxjs';
import { delay, tap } from 'rxjs/operators';
import { CentinelaDataService } from './centinela-data.service';
import {
  Camera,
  Incident,
  OperatorPreferences,
  User,
  UserRole,
  Zone
} from '../models/database.models';

export interface StoredAuthSession {
  token: string;
  userId: number;
  email: string;
  role: UserRole;
  rememberMe: boolean;
  issuedAt: string;
}

export interface LoginResult {
  success: boolean;
  user?: User;
  token?: string;
  errorMessage?: string;
}

interface MockCredential {
  email: string;
  password: string;
  userId: number;
}

const SESSION_STORAGE_KEY = 'centinela_auth_session_v1';

@Injectable({
  providedIn: 'root'
})
export class AuthService {
  private readonly data = inject(CentinelaDataService);
  private readonly router = inject(Router);

  /**
   * Mock credentials ready to be replaced by a POST /api/auth/login (JWT) endpoint.
   */
  private readonly mockCredentials: MockCredential[] = [
    { email: 'rquispe@centinela.edu.pe', password: 'Admin123!', userId: 3 },
    { email: 'cmendoza@centinela.edu.pe', password: 'Admin123!', userId: 1 },
    { email: 'vsalazar@centinela.edu.pe', password: 'Operador123!', userId: 2 }
  ];

  readonly demoAccounts = {
    admin: {
      label: 'Administrador',
      email: 'rquispe@centinela.edu.pe',
      password: 'Admin123!'
    },
    operator: {
      label: 'Operador',
      email: 'vsalazar@centinela.edu.pe',
      password: 'Operador123!'
    }
  } as const;

  readonly currentUser = this.data.currentUser;
  private readonly _isAuthenticated = signal<boolean>(false);
  private readonly _accessToken = signal<string | null>(null);

  readonly isAuthenticated = this._isAuthenticated.asReadonly();
  readonly accessToken = this._accessToken.asReadonly();

  readonly operatorPreferences = signal<OperatorPreferences>({
    soundEnabled: true,
    screenNotifications: true,
    initialView: 'inicio'
  });

  readonly isOperator = computed(() => this.currentUser().role === 'OPERATOR');
  readonly isAdmin = computed(
    () => this.currentUser().role === 'ADMIN' || this.currentUser().role === 'SUPERVISOR'
  );

  readonly currentRoleLabel = computed(() => {
    const role = this.currentUser().role;
    if (role === 'OPERATOR') return 'Operador';
    if (role === 'ADMIN') return 'Administrador';
    return 'Supervisor';
  });

  readonly assignedZoneIds = computed<number[]>(() => {
    const user = this.currentUser();
    if (user.role !== 'OPERATOR') {
      return this.data.zones().map((z) => z.id);
    }
    return user.assigned_zone_ids ?? [1, 2, 4];
  });

  readonly assignedZones = computed<Zone[]>(() => {
    const ids = this.assignedZoneIds();
    return this.data.zones().filter((z) => ids.includes(z.id) && z.is_active);
  });

  readonly assignedCameras = computed<Camera[]>(() => {
    const ids = this.assignedZoneIds();
    return this.data.cameras().filter((c) => ids.includes(c.zone_id) && c.is_active);
  });

  readonly assignedOnlineCameras = computed<Camera[]>(() =>
    this.assignedCameras().filter((c) => c.status === 'ONLINE')
  );

  readonly assignedIncidents = computed<Incident[]>(() => {
    const camIds = new Set(this.assignedCameras().map((c) => c.id));
    return this.data.incidents().filter((inc) => camIds.has(inc.camera_id));
  });

  readonly assignedPendingIncidents = computed<Incident[]>(() =>
    this.assignedIncidents().filter((inc) => inc.review_status === 'PENDING')
  );

  readonly assignedReviewedTodayCount = computed<number>(() =>
    this.assignedIncidents().filter(
      (inc) => inc.review_status !== 'PENDING' && inc.occurred_at.startsWith('2026-11-18')
    ).length
  );

  constructor() {
    this.restoreSessionFromStorage();
  }

  /**
   * Simulates an asynchronous REST/JWT login request (~600ms).
   */
  login(email: string, password: string, rememberMe = true): Observable<LoginResult> {
    const normalizedEmail = email.trim().toLowerCase();
    const matchedCred = this.mockCredentials.find(
      (c) => c.email.toLowerCase() === normalizedEmail && c.password === password
    );

    if (!matchedCred) {
      return of<LoginResult>({
        success: false,
        errorMessage:
          'El correo o la contraseña no son correctos. Verifica tus datos o usa uno de los accesos rápidos.'
      }).pipe(delay(600));
    }

    const user = this.data.users().find((u) => u.id === matchedCred.userId);
    if (!user || !user.is_active) {
      return of<LoginResult>({
        success: false,
        errorMessage: 'Esta cuenta se encuentra desactivada. Contacta al administrador del sistema.'
      }).pipe(delay(600));
    }

    const mockJwt = this.buildMockJwt(user);
    return of<LoginResult>({
      success: true,
      user,
      token: mockJwt
    }).pipe(
      delay(600),
      tap(() => {
        this.applyAuthenticatedSession(user, mockJwt, rememberMe);
      })
    );
  }

  logout(): void {
    this._isAuthenticated.set(false);
    this._accessToken.set(null);
    this.clearStoredSession();
    this.data.clearNotice();
    this.router.navigate(['/login']);
  }

  hasRole(allowedRoles: UserRole[]): boolean {
    return this._isAuthenticated() && allowedRoles.includes(this.currentUser().role);
  }

  getHomeRouteForCurrentRole(): string {
    if (!this._isAuthenticated()) {
      return '/login';
    }
    if (this.isOperator()) {
      const pref = this.operatorPreferences().initialView;
      if (pref === 'monitoreo') return '/operador/monitoreo';
      if (pref === 'alertas') return '/operador/alertas';
      return '/operador/inicio';
    }
    return '/monitoreo';
  }

  switchRoleMode(mode: 'ADMIN' | 'OPERATOR'): void {
    const users = this.data.users();
    const targetUser =
      mode === 'OPERATOR'
        ? users.find((u) => u.role === 'OPERATOR' && u.is_active)
        : users.find((u) => u.role === 'ADMIN' && u.is_active) ??
          users.find((u) => u.role === 'SUPERVISOR' && u.is_active);

    if (targetUser) {
      const mockJwt = this.buildMockJwt(targetUser);
      this.applyAuthenticatedSession(targetUser, mockJwt, true);
    }

    const targetRoute = mode === 'OPERATOR' ? this.getHomeRouteForCurrentRole() : '/monitoreo';
    this.router.navigate([targetRoute]);
  }

  updatePreferences(partial: Partial<OperatorPreferences>): void {
    this.operatorPreferences.update((curr) => ({ ...curr, ...partial }));
  }

  confirmIncidentAndSendWarning(incidentId: number, notes?: string): void {
    const inc = this.data.incidents().find((i) => i.id === incidentId);
    this.data.reviewIncident(incidentId, 'CONFIRMED', notes);
    this.data.clearNotice();

    if (inc) {
      const now = new Date().toISOString();
      const activeContacts = this.data
        .emergencyContacts()
        .filter((c) => c.is_active && c.receives_email && c.email);

      activeContacts.forEach((contact, idx) => {
        this.data.notifications.update((list) => [
          {
            id: Math.max(...list.map((n) => n.id), 900) + 1 + idx,
            incident_id: incidentId,
            contact_id: contact.id,
            recipient_email: contact.email!,
            status: 'SENT',
            error: null,
            sent_at: now
          },
          ...list
        ]);
      });

      const cam = this.data.getCameraById(inc.camera_id);
      if (cam) {
        this.data.sirens.update((sList) =>
          sList.map((s) => (s.zone_id === cam.zone_id && s.is_active ? { ...s, is_sounding: true } : s))
        );
      }
    }
  }

  dismissIncidentAsFalsePositive(incidentId: number, notes?: string): void {
    this.data.reviewIncident(incidentId, 'DISMISSED', notes);
    this.data.clearNotice();
  }

  changePassword(currentPassword: string, newPassword: string): boolean {
    if (!currentPassword || newPassword.length < 8) return false;
    const uid = this.currentUser().id;
    const newHash = `$2b$12$updated_${Date.now().toString(36)}`;
    this.data.users.update((list) =>
      list.map((u) => (u.id === uid ? { ...u, password_hash: newHash } : u))
    );
    this.data.currentUser.update((u) => ({ ...u, password_hash: newHash }));

    const cred = this.mockCredentials.find((c) => c.userId === uid);
    if (cred) {
      cred.password = newPassword;
    }
    return true;
  }

  // --- PRIVATE STORAGE HELPERS ---
  private applyAuthenticatedSession(user: User, token: string, rememberMe: boolean): void {
    this.data.currentUser.set(user);
    this.data.clearNotice();
    this._accessToken.set(token);
    this._isAuthenticated.set(true);

    const payload: StoredAuthSession = {
      token,
      userId: user.id,
      email: user.email,
      role: user.role,
      rememberMe,
      issuedAt: new Date().toISOString()
    };

    this.clearStoredSession();
    try {
      const storage = rememberMe ? window.localStorage : window.sessionStorage;
      storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota / SSR errors
    }
  }

  private restoreSessionFromStorage(): void {
    try {
      const raw =
        window.localStorage.getItem(SESSION_STORAGE_KEY) ||
        window.sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return;

      const parsed = JSON.parse(raw) as StoredAuthSession;
      const foundUser = this.data.users().find((u) => u.id === parsed.userId && u.is_active);
      if (foundUser && parsed.token) {
        this.data.currentUser.set(foundUser);
        this._accessToken.set(parsed.token);
        this._isAuthenticated.set(true);
      } else {
        this.clearStoredSession();
      }
    } catch {
      this.clearStoredSession();
    }
  }

  private clearStoredSession(): void {
    try {
      window.localStorage.removeItem(SESSION_STORAGE_KEY);
      window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  private buildMockJwt(user: User): string {
    const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = btoa(
      JSON.stringify({ sub: user.id, email: user.email, role: user.role, iat: Math.floor(Date.now() / 1000) })
    );
    return `${header}.${body}.mock-centinela-signature`;
  }
}
