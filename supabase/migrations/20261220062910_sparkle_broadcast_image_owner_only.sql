drop policy if exists sparkle_broadcast_image_owner_upload on storage.objects;
create policy sparkle_broadcast_image_owner_upload
  on storage.objects
  for insert
  to authenticated
  with check (
    (select auth.uid()) = 'ca9af56e-567f-40b7-ab08-17503089a0d2'::uuid
    and bucket_id = 'sparkle-broadcast-images'
    and (storage.foldername(name))[1] = 'campaigns'
    and (storage.foldername(name))[2] = 'ca9af56e-567f-40b7-ab08-17503089a0d2'
  );

drop policy if exists sparkle_broadcast_image_owner_delete on storage.objects;
create policy sparkle_broadcast_image_owner_delete
  on storage.objects
  for delete
  to authenticated
  using (
    (select auth.uid()) = 'ca9af56e-567f-40b7-ab08-17503089a0d2'::uuid
    and bucket_id = 'sparkle-broadcast-images'
    and (storage.foldername(name))[1] = 'campaigns'
    and (storage.foldername(name))[2] = 'ca9af56e-567f-40b7-ab08-17503089a0d2'
  );
