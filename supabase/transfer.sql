-- Run this once in the Supabase SQL editor (after schema.sql).
-- Sending books between your own devices: the app opens a private Realtime channel
-- named "transfer:<your user id>" so your devices can find each other and set up a
-- direct connection. These rules let each signed-in user join only their own channel.
-- No audio passes through Supabase; only small connection messages.

create policy "Users use their own transfer channel (read)"
  on realtime.messages
  for select
  to authenticated
  using ((select realtime.topic()) = 'transfer:' || (select auth.uid())::text);

create policy "Users use their own transfer channel (write)"
  on realtime.messages
  for insert
  to authenticated
  with check ((select realtime.topic()) = 'transfer:' || (select auth.uid())::text);
