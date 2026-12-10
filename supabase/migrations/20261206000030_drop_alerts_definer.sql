-- Deleting a person goes through Supabase Auth, which removes the login as its own database role; the
-- profile goes by cascade and this trigger then ran as that role, which has no rights on alerts. Every
-- other trigger on that path already runs with its owner's rights. This one now does too.
alter function private.drop_alerts_on() security definer;
