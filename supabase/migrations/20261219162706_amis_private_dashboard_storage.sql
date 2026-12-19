insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('amis-dashboard', 'amis-dashboard', false, 5242880, array['application/json'])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "authenticated_read_amis_dashboard" on storage.objects;
create policy "authenticated_read_amis_dashboard"
on storage.objects
for select
to authenticated
using (bucket_id = 'amis-dashboard');
