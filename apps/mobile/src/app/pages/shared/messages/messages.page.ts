import { Component, OnDestroy, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonRefresher,
  IonRefresherContent,
  IonTitle,
  IonToolbar,
} from '@ionic/angular';
import { ApiClient } from '@vits/shared-network';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../../../core/auth.service';

interface Contact {
  id: string;
  name: string;
  role: string;
  universityId?: string;
}

interface Message {
  id: string;
  from: string;
  to: string;
  text: string;
  createdAt: string;
}

@Component({
  standalone: true,
  imports: [
    IonContent,
    IonRefresher,
    IonRefresherContent,
    IonHeader,
    IonToolbar,
    IonButtons,
    IonBackButton,
    IonTitle,
    IonButton,
    IonIcon,
    FormsModule,
  ],
  template: `
    <ion-content [fullscreen]="true">
      <ion-refresher slot="fixed" (ionRefresh)="handleRefresh($event)">
        <ion-refresher-content pullingText="Pull to refresh" refreshingSpinner="crescent"></ion-refresher-content>
      </ion-refresher>
      <ion-header class="ion-no-border vits-scroll-header">
        <ion-toolbar>
          <ion-buttons slot="start">
            <ion-back-button defaultHref="/"></ion-back-button>
          </ion-buttons>
          <ion-title>Messages</ion-title>
          <ion-buttons slot="end">
            <ion-button fill="clear" (click)="load()" aria-label="Refresh messages">
              <ion-icon name="refresh-outline"></ion-icon>
            </ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>

      <div class="vits-page vits-stack">
        @if (recentConversations.length > 0) {
          <div class="vits-card vits-stack">
            <strong class="vits-msg-label">Recent Messages</strong>
            <div class="vits-stack">
              @for (conv of recentConversations; track conv.partnerId) {
                <ion-button
                  expand="block"
                  [fill]="selected === conv.partnerId ? 'solid' : 'outline'"
                  (click)="selected = conv.partnerId"
                >
                  {{ conv.partnerName }} · {{ conv.partnerRole.toUpperCase() }} — {{ conv.preview }}
                </ion-button>
              }
            </div>
          </div>
        }

        <div class="vits-card vits-stack">
          <label class="vits-msg-label" for="vits-msg-search">Find Recipient</label>
          <input
            id="vits-msg-search"
            type="search"
            class="vits-msg-input"
            [(ngModel)]="recipientSearch"
            [placeholder]="auth.role() === 'STUDENT' ? 'Type student exact full name or search OIC…' : 'Search name, role, or ID…'"
          />
          @if (auth.role() === 'STUDENT') {
            <small class="vits-muted">
              Students must enter another student’s exact full name for them to appear. OICs appear normally.
            </small>
          }
          @if (recipientSearch.trim() && visibleContacts.length > 0) {
            <div class="vits-row">
              @for (c of visibleContacts.slice(0, 6); track c.id) {
                <ion-button
                  size="small"
                  [fill]="selected === c.id ? 'solid' : 'outline'"
                  (click)="selected = c.id"
                >
                  {{ c.name }} · {{ c.role.toUpperCase() }}
                </ion-button>
              }
            </div>
          }
          <label class="vits-msg-label" for="vits-msg-contact">Conversation</label>
          <select id="vits-msg-contact" class="vits-msg-select" [(ngModel)]="selected">
            <option value="">Choose a contact</option>
            @for (c of visibleContacts; track c.id) {
              <option [value]="c.id">{{ c.name }} · {{ c.role.toUpperCase() }}</option>
            }
          </select>
        </div>

        @if (error) {
          <div class="vits-banner bad" role="alert">{{ error }}</div>
        }

        <section class="vits-msg-thread">
          @for (m of thread; track m.id) {
            <article class="vits-msg-bubble" [class.mine]="m.from === auth.currentUser()?.id">
              <p>{{ m.text }}</p>
              <small>{{ formatTs(m.createdAt) }}</small>
            </article>
          } @empty {
            <div class="vits-empty">
              {{ selected ? 'No messages in this conversation yet.' : 'Select a contact to view your conversation.' }}
            </div>
          }
        </section>

        @if (selected) {
          <form class="vits-card vits-stack" (ngSubmit)="send()">
            <textarea
              name="draft"
              class="vits-msg-input"
              [(ngModel)]="draft"
              maxlength="2000"
              rows="3"
              placeholder="Write a message (max 2000 characters)"
            ></textarea>
            <ion-button expand="block" type="submit" [disabled]="busy || !draft.trim() || auth.isOffline()">
              {{ busy ? 'Sending…' : 'Send message' }}
            </ion-button>
          </form>
        }
      </div>
    </ion-content>
  `,
  styles: `
    .vits-msg-label {
      font-weight: 600;
      color: var(--vits-text);
    }
    .vits-msg-select,
    .vits-msg-input {
      display: block;
      width: 100%;
      padding: var(--vits-space-3);
      border: 1px solid var(--vits-border);
      border-radius: var(--vits-radius-sm);
      background: var(--vits-surface);
      color: var(--vits-text);
      font: inherit;
    }
    .vits-msg-thread {
      min-height: 200px;
      display: flex;
      flex-direction: column;
      gap: var(--vits-space-3);
    }
    .vits-msg-bubble {
      align-self: flex-start;
      max-width: 85%;
      background: var(--vits-soft-purple);
      color: var(--vits-text);
      border-radius: var(--vits-radius);
      padding: var(--vits-space-3) var(--vits-space-4);
      overflow-wrap: anywhere;
    }
    .vits-msg-bubble.mine {
      align-self: flex-end;
      background: var(--vits-soft-blue);
      color: var(--vits-text);
    }
    .vits-msg-bubble p {
      margin: 0 0 var(--vits-space-2);
      white-space: pre-wrap;
    }
    .vits-msg-bubble small {
      color: var(--vits-muted);
    }
  `,
})
export class MessagesPage implements OnDestroy {
  readonly auth = inject(AuthService);
  private readonly api = inject(ApiClient, { optional: true });

  contacts: Contact[] = [];
  messages: Message[] = [];
  recipientSearch = '';
  selected = '';
  draft = '';
  error = '';
  busy = false;
  private timer?: ReturnType<typeof setInterval>;

  get recentConversations(): Array<{
    partnerId: string;
    partnerName: string;
    partnerRole: string;
    preview: string;
    createdAt: string;
  }> {
    const myId = this.auth.currentUser()?.id;
    if (!myId) return [];
    const byPartner = new Map<
      string,
      { partnerId: string; partnerName: string; partnerRole: string; preview: string; createdAt: string }
    >();
    const ordered = [...this.messages].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const m of ordered) {
      const partnerId: string = m.from === myId ? m.to : m.from;
      if (!partnerId || partnerId === myId || byPartner.has(partnerId)) continue;
      const contact = this.contacts.find((c) => c.id === partnerId);
      const preview = m.text.length > 42 ? `${m.text.slice(0, 42)}…` : m.text;
      byPartner.set(partnerId, {
        partnerId,
        partnerName: contact?.name ?? partnerId,
        partnerRole: contact?.role ?? 'user',
        preview,
        createdAt: m.createdAt,
      });
    }
    return Array.from(byPartner.values());
  }

  get visibleContacts(): Contact[] {
    const q = this.recipientSearch.trim().toLowerCase();
    const isStudent = this.auth.role() === 'STUDENT';
    return this.contacts.filter((c) => {
      if (isStudent && c.role === 'admin') return false;
      if (c.id === this.selected) return true;
      if (isStudent && c.role === 'student') {
        return q.length > 0 && c.name.trim().toLowerCase() === q;
      }
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.role.toLowerCase().includes(q) ||
        (c.universityId ?? '').toLowerCase().includes(q)
      );
    });
  }

  get thread(): Message[] {
    if (!this.selected) return [];
    return this.messages.filter((m) => m.from === this.selected || m.to === this.selected);
  }

  ionViewWillEnter(): void {
    void this.load();
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.load(), 5000);
  }

  ionViewWillLeave(): void {
    clearInterval(this.timer);
  }

  ngOnDestroy(): void {
    clearInterval(this.timer);
  }

  formatTs(iso: string): string {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return iso;
    return dt.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  async load(): Promise<void> {
    if (!this.api || this.auth.isOffline() || !this.auth.isAuthenticated()) return;
    try {
      const r = await firstValueFrom(
        this.api.get<{ contacts: Contact[]; messages: Message[] }>('/messages', {
          endpointGroup: 'identity',
        }),
      );
      this.contacts = r.contacts;
      this.messages = r.messages;
      this.error = '';
    } catch (e) {
      this.error = e instanceof Error ? e.message : 'Unable to load messages';
    }
  }

  async handleRefresh(event: Event): Promise<void> {
    try {
      await this.load();
    } finally {
      void (event as { target?: { complete?: () => void } }).target?.complete?.();
    }
  }

  async send(): Promise<void> {
    if (!this.api || this.busy || !this.selected || !this.draft.trim()) return;
    this.busy = true;
    try {
      await firstValueFrom(
        this.api.post<{ to: string; text: string }, { message: Message }>(
          '/messages',
          { to: this.selected, text: this.draft },
          { endpointGroup: 'identity' },
        ),
      );
      this.draft = '';
      await this.load();
    } catch (e) {
      this.error = e instanceof Error ? e.message : 'Unable to send message';
    } finally {
      this.busy = false;
    }
  }
}
