alter table public.sparkle_email_campaigns
  add column if not exists image_url text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'sparkle-broadcast-images',
  'sparkle-broadcast-images',
  true,
  3145728,
  array['image/jpeg', 'image/png', 'image/gif']
)
on conflict (id) do update
set
  name = excluded.name,
  public = true,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'sparkle_broadcast_image_owner_upload'
  ) then
    create policy sparkle_broadcast_image_owner_upload
      on storage.objects
      for insert
      to authenticated
      with check (
        bucket_id = 'sparkle-broadcast-images'
        and (storage.foldername(name))[1] = 'campaigns'
        and (storage.foldername(name))[2] = 'ca9af56e-567f-40b7-ab08-17503089a0d2'
      );
  end if;

  if not exists (
    select 1 from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'sparkle_broadcast_image_owner_delete'
  ) then
    create policy sparkle_broadcast_image_owner_delete
      on storage.objects
      for delete
      to authenticated
      using (
        bucket_id = 'sparkle-broadcast-images'
        and (storage.foldername(name))[1] = 'campaigns'
        and (storage.foldername(name))[2] = 'ca9af56e-567f-40b7-ab08-17503089a0d2'
      );
  end if;
end $$;
