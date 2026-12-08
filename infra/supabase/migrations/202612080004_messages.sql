CREATE TABLE IF NOT EXISTS public.messages (
  id TEXT PRIMARY KEY,
  sender_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  recipient_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_sender_created ON public.messages (sender_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_recipient_created ON public.messages (recipient_user_id, created_at);
