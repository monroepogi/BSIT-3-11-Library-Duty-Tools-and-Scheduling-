import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AdminApiService } from '../../core/admin-api.service';
import { AdminAuthService } from '../../core/admin-auth.service';

interface ContactRow {
  id: string;
  name: string;
  role: string;
  universityId: string;
}

interface MessageRow {
  id: string;
  from: string;
  to: string;
  text: string;
  createdAt: string;
}

@Component({
  selector: 'vits-admin-messages',
  standalone: true,
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="admin-page-header">
      <div>
        <h1 class="admin-page-title">Messages</h1>
      </div>
      <button type="button" class="admin-btn secondary sm" (click)="load()" [disabled]="loading()">
        Refresh
      </button>
    </div>

    @if (error()) {
      <div class="vits-banner bad" role="alert">{{ error() }}</div>
    }

    <div class="admin-grid-2">
      <div class="vits-card vits-stack">
        @if (recentConversations().length > 0) {
          <h2 class="vits-heading">Recent Messages</h2>
          <div class="vits-stack">
            @for (conv of recentConversations(); track conv.partnerId) {
              <button
                type="button"
                class="admin-btn sm"
                [class.secondary]="selectedId() !== conv.partnerId"
                (click)="selectedId.set(conv.partnerId)"
              >
                {{ conv.partnerName }} ({{ conv.partnerRole.toUpperCase() }}) — {{ conv.preview }}
              </button>
            }
          </div>
        }

        <h2 class="vits-heading">Recipients (OIC &amp; Students)</h2>
        <input
          class="admin-input"
          type="search"
          aria-label="Search recipients"
          placeholder="Search name, role, or ID..."
          [ngModel]="recipientSearch()"
          (ngModelChange)="recipientSearch.set($event)"
        />
        <select
          class="admin-select"
          aria-label="Select recipient"
          [ngModel]="selectedId()"
          (ngModelChange)="selectedId.set($event)"
        >
          <option value="">Choose a recipient ({{ filteredContacts().length }})</option>
          @for (c of filteredContacts(); track c.id) {
            <option [value]="c.id">{{ c.name }} · {{ c.role.toUpperCase() }} ({{ c.universityId }})</option>
          }
        </select>
        @if (recipientSearch().trim() && filteredContacts().length > 0) {
          <div class="vits-row" style="justify-content: flex-start;">
            @for (c of filteredContacts().slice(0, 8); track c.id) {
              <button
                type="button"
                class="admin-btn sm"
                [class.secondary]="selectedId() !== c.id"
                (click)="selectedId.set(c.id)"
              >
                {{ c.name }} ({{ c.role.toUpperCase() }})
              </button>
            }
          </div>
        }
      </div>

      <div class="vits-card vits-stack">
        <h2 class="vits-heading">Conversation Thread</h2>
        @if (!selectedContact()) {
          <div class="admin-state-box">Select a recipient to view messages and reply.</div>
        } @else {
          <div class="vits-muted">
            Chatting with <strong>{{ selectedContact()!.name }}</strong> · {{ selectedContact()!.role.toUpperCase() }}
          </div>
          <div class="vits-stack">
            @for (m of thread(); track m.id) {
              <div class="admin-slot-card">
                <div class="vits-row">
                  <strong>{{ m.from === auth.currentUser()?.id ? 'You' : selectedContact()!.name }}</strong>
                  <span class="vits-muted">{{ formatTs(m.createdAt) }}</span>
                </div>
                <div>{{ m.text }}</div>
              </div>
            } @empty {
              <div class="admin-state-box">No messages with {{ selectedContact()!.name }} yet.</div>
            }
          </div>

          <form class="vits-stack" (ngSubmit)="send()">
            <textarea
              class="admin-textarea"
              name="draft"
              rows="3"
              maxlength="2000"
              placeholder="Write a message (max 2000 characters)..."
              [(ngModel)]="draft"
            ></textarea>
            <button type="submit" class="admin-btn" [disabled]="busy() || !draft.trim()">
              {{ busy() ? 'Sending...' : 'Send Message' }}
            </button>
          </form>
        }
      </div>
    </div>
  `,
})
export class AdminMessagesPage implements OnInit {
  private readonly api = inject(AdminApiService);
  readonly auth = inject(AdminAuthService);
  private readonly destroyRef = inject(DestroyRef);

  readonly contacts = signal<ContactRow[]>([]);
  readonly messages = signal<MessageRow[]>([]);
  readonly recipientSearch = signal('');
  readonly selectedId = signal('');
  readonly loading = signal(false);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  draft = '';

  readonly filteredContacts = computed(() => {
    const q = this.recipientSearch().trim().toLowerCase();
    return this.contacts().filter(
      (c) =>
        !q ||
        c.name.toLowerCase().includes(q) ||
        c.role.toLowerCase().includes(q) ||
        c.universityId.toLowerCase().includes(q),
    );
  });

  readonly selectedContact = computed(
    () => this.contacts().find((c) => c.id === this.selectedId()) ?? null,
  );

  readonly recentConversations = computed(() => {
    const myId = this.auth.currentUser()?.id;
    if (!myId) return [];
    const byPartner = new Map<
      string,
      { partnerId: string; partnerName: string; partnerRole: string; preview: string }
    >();
    const ordered = [...this.messages()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const m of ordered) {
      const partnerId: string = m.from === myId ? m.to : m.from;
      if (!partnerId || partnerId === myId || byPartner.has(partnerId)) continue;
      const contact = this.contacts().find((c) => c.id === partnerId);
      const preview = m.text.length > 42 ? `${m.text.slice(0, 42)}…` : m.text;
      byPartner.set(partnerId, {
        partnerId,
        partnerName: contact?.name ?? partnerId,
        partnerRole: contact?.role ?? 'user',
        preview,
      });
    }
    return Array.from(byPartner.values());
  });

  readonly thread = computed(() => {
    const id = this.selectedId();
    if (!id) return [];
    return this.messages().filter((m) => m.from === id || m.to === id);
  });

  ngOnInit(): void {
    void this.load();
    if (typeof window !== 'undefined') {
      const timer = setInterval(() => void this.load(), 8_000);
      this.destroyRef.onDestroy(() => clearInterval(timer));
    }
  }

  async load(): Promise<void> {
    this.loading.set(true);
    try {
      const res = await this.api.getMessages();
      this.contacts.set(res.contacts);
      this.messages.set(res.messages);
      this.error.set(null);
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
    } finally {
      this.loading.set(false);
    }
  }

  async send(): Promise<void> {
    const to = this.selectedId();
    if (!to || !this.draft.trim() || this.busy()) return;
    this.busy.set(true);
    try {
      await this.api.sendMessage(to, this.draft.trim());
      this.draft = '';
      await this.load();
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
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
}
