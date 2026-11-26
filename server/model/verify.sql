-- Offline integrity fixtures for checklist item 02. Run after domain.sql with ON_ERROR_STOP.
BEGIN;
SET LOCAL search_path = manju_domain, pg_catalog;

DO $verify$
DECLARE
  member_main uuid := gen_random_uuid();
  member_other uuid := gen_random_uuid();
  workspace_main uuid := gen_random_uuid();
  workspace_other uuid := gen_random_uuid();
  p_main uuid := gen_random_uuid();
  p_other uuid := gen_random_uuid();
  episode_main uuid := gen_random_uuid();
  script_main uuid := gen_random_uuid();
  script_v1 uuid := gen_random_uuid();
  script_v2 uuid := gen_random_uuid();
  scene_main uuid := gen_random_uuid();
  character_main uuid := gen_random_uuid();
  character_other uuid := gen_random_uuid();
  asset_v1 uuid := gen_random_uuid();
  asset_v2 uuid := gen_random_uuid();
  asset_other_v1 uuid := gen_random_uuid();
  shot_main uuid := gen_random_uuid();
  shot_other uuid := gen_random_uuid();
  revision_main uuid := gen_random_uuid();
  revision_other uuid := gen_random_uuid();
  snapshot_main uuid := gen_random_uuid();
  manifest_main uuid := gen_random_uuid();
  job_image uuid := gen_random_uuid();
  job_video uuid := gen_random_uuid();
  job_image_key uuid := gen_random_uuid();
  media_image uuid := gen_random_uuid();
  media_image_alt uuid := gen_random_uuid();
  media_video uuid := gen_random_uuid();
  candidate_image uuid := gen_random_uuid();
  candidate_image_alt uuid := gen_random_uuid();
  candidate_video uuid := gen_random_uuid();
  selected_image uuid := gen_random_uuid();
  selected_video uuid := gen_random_uuid();
  selected_image_alt uuid := gen_random_uuid();
  restored_image uuid := gen_random_uuid();
  run_main uuid := gen_random_uuid();
  task_writer uuid := gen_random_uuid();
  task_asset uuid := gen_random_uuid();
  task_reviewer uuid := gen_random_uuid();
  artifact_pending uuid := gen_random_uuid();
  artifact_approved uuid := gen_random_uuid();
  artifact_rejected uuid := gen_random_uuid();
BEGIN
  INSERT INTO accounts (id) VALUES (member_main), (member_other);
  INSERT INTO workspaces (id, title) VALUES (workspace_main, 'Main workspace'), (workspace_other, 'Other workspace');
  INSERT INTO workspace_members (workspace_id, account_id, role)
    VALUES (workspace_main, member_main, 'owner'), (workspace_other, member_other, 'owner');
  INSERT INTO projects (id, workspace_id, title) VALUES (p_main, workspace_main, 'Main project'), (p_other, workspace_other, 'Other project');
  INSERT INTO episodes (project_id, id, ordinal, title) VALUES (p_main, episode_main, 1, 'Episode 1');
  INSERT INTO scripts (project_id, episode_id, id, mode, original_text)
    VALUES (p_main, episode_main, script_main, 'import', 'An envelope lies on the desk.');
  INSERT INTO script_versions (project_id, episode_id, script_id, id, ordinal, base_version_id, kind, body) VALUES
    (p_main, episode_main, script_main, script_v1, 1, NULL, 'parsed', 'An envelope lies on the desk.'),
    (p_main, episode_main, script_main, script_v2, 2, script_v1, 'edited', 'The envelope is sealed.');

  BEGIN
    UPDATE scripts SET original_text = 'Overwrite' WHERE id = script_main;
    RAISE EXCEPTION 'Original script accepted an update';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    UPDATE script_versions SET body = 'Overwrite' WHERE id = script_v1;
    RAISE EXCEPTION 'Historical script version accepted an update';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    INSERT INTO episode_script_selections (project_id, episode_id, script_version_id)
      VALUES (p_main, episode_main, script_v2);
    RAISE EXCEPTION 'Unapproved script became the formal version';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO script_approvals (project_id, episode_id, script_version_id, approved_by)
    VALUES (p_main, episode_main, script_v1, member_main);
  INSERT INTO script_approvals (project_id, episode_id, script_version_id, origin, approved_by, approved_at)
    VALUES (p_main, episode_main, script_v2, 'legacy', NULL, NULL);
  INSERT INTO episode_script_selections (project_id, episode_id, script_version_id)
    VALUES (p_main, episode_main, script_v1);
  INSERT INTO scenes (project_id, episode_id, script_version_id, id, ordinal, title, source_start, source_end)
    VALUES (p_main, episode_main, script_v1, scene_main, 1, 'Desk', 0, 29);

  INSERT INTO assets (project_id, id, ordinal, kind, name)
    VALUES (p_main, character_main, 1, 'character', 'Courier'), (p_other, character_other, 1, 'character', 'Other courier');
  INSERT INTO asset_versions (project_id, asset_id, id, revision, description) VALUES
    (p_main, character_main, asset_v1, 1, 'Gray coat'),
    (p_main, character_main, asset_v2, 2, 'Blue coat'),
    (p_other, character_other, asset_other_v1, 1, 'Brown coat');
  INSERT INTO asset_approvals (project_id, asset_id, asset_version_id, approved_by) VALUES
    (p_main, character_main, asset_v1, member_main), (p_other, character_other, asset_other_v1, member_other);

  BEGIN
    UPDATE asset_versions SET description = 'Overwrite' WHERE id = asset_v1;
    RAISE EXCEPTION 'Historical asset version accepted an update';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  INSERT INTO shots (project_id, episode_id, id, ordinal)
    VALUES (p_main, episode_main, shot_main, 1), (p_main, episode_main, shot_other, 2);
  INSERT INTO shot_revisions
    (project_id, episode_id, shot_id, id, revision, script_version_id, scene_id, title, description, duration_ms, aspect)
    VALUES
    (p_main, episode_main, shot_main, revision_main, 1, script_v1, scene_main, 'Courier arrives', 'A door opens.', 4000, '9:16'),
    (p_main, episode_main, shot_other, revision_other, 1, script_v1, scene_main, 'Envelope', 'The desk is in frame.', 4000, '9:16');

  BEGIN
    INSERT INTO shot_asset_bindings
      (project_id, episode_id, shot_id, shot_revision_id, asset_id, asset_kind, asset_version_id, ordinal)
      VALUES (p_main, episode_main, shot_main, revision_main, character_other, 'character', asset_other_v1, 1);
    RAISE EXCEPTION 'Cross-project asset binding succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO shot_asset_bindings
      (project_id, episode_id, shot_id, shot_revision_id, asset_id, asset_kind, asset_version_id, ordinal)
      VALUES (p_main, episode_main, shot_main, revision_main, character_main, 'character', asset_v2, 1);
    RAISE EXCEPTION 'An unapproved asset version was bound';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO shot_asset_bindings
    (project_id, episode_id, shot_id, shot_revision_id, asset_id, asset_kind, asset_version_id, ordinal)
    VALUES (p_main, episode_main, shot_main, revision_main, character_main, 'character', asset_v1, 1);
  RAISE NOTICE 'PASS original and versions are immutable, formal script and bindings require in-scope approval';

  INSERT INTO story_events (project_id, episode_id, script_version_id, sequence, scene_id, subject_asset_id, kind, change, approved_by)
    VALUES (p_main, episode_main, script_v1, 1, scene_main, character_main, 'costume', jsonb_build_object('version', asset_v1), member_main);
  BEGIN
    INSERT INTO state_snapshots (project_id, episode_id, script_version_id, id, through_sequence, state, sha256)
      VALUES (p_main, episode_main, script_v1, gen_random_uuid(), 2, '{}', repeat('a', 64));
    RAISE EXCEPTION 'A state snapshot advanced beyond confirmed events';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO state_snapshots (project_id, episode_id, script_version_id, id, through_sequence, state, sha256)
    VALUES (p_main, episode_main, script_v1, snapshot_main, 1, jsonb_build_object('costume', asset_v1), repeat('a', 64));
  INSERT INTO generation_manifests
    (project_id, episode_id, shot_id, id, ordinal, shot_revision_id, script_version_id, state_snapshot_id, snapshot, sha256)
    VALUES (p_main, episode_main, shot_main, manifest_main, 1, revision_main, script_v1, snapshot_main, '{}', repeat('b', 64));
  INSERT INTO generation_jobs (project_id, episode_id, shot_id, id, manifest_id, idempotency_key, kind, state) VALUES
    (p_main, episode_main, shot_main, job_image, manifest_main, job_image_key, 'image', 'succeeded'),
    (p_main, episode_main, shot_main, job_video, manifest_main, gen_random_uuid(), 'video', 'succeeded');
  BEGIN
    INSERT INTO generation_jobs (project_id, episode_id, shot_id, id, manifest_id, idempotency_key, kind, state)
      VALUES (p_main, episode_main, shot_main, gen_random_uuid(), manifest_main, job_image_key, 'image', 'queued');
    RAISE EXCEPTION 'A generation request could reuse an idempotency key';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  INSERT INTO media_files (project_id, id, ordinal, kind, object_key, mime_type, size_bytes, sha256) VALUES
    (p_main, media_image, 1, 'image', media_image::text, 'image/png', 64, repeat('c', 64)),
    (p_main, media_image_alt, 2, 'image', media_image_alt::text, 'image/png', 64, repeat('d', 64)),
    (p_main, media_video, 3, 'video', media_video::text, 'video/mp4', 128, repeat('e', 64));
  INSERT INTO shot_candidates (project_id, episode_id, shot_id, id, job_id, kind, media_id, source_image_id) VALUES
    (p_main, episode_main, shot_main, candidate_image, job_image, 'image', media_image, NULL),
    (p_main, episode_main, shot_main, candidate_image_alt, job_image, 'image', media_image_alt, NULL),
    (p_main, episode_main, shot_main, candidate_video, job_video, 'video', media_video, candidate_image);
  BEGIN
    INSERT INTO shot_selection_events (project_id, episode_id, shot_id, kind, id, candidate_id, selected_by)
      VALUES (p_main, episode_main, shot_main, 'video', gen_random_uuid(), candidate_image, member_main);
    RAISE EXCEPTION 'An image candidate could be selected as video';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO shot_selection_events (project_id, episode_id, shot_id, kind, id, candidate_id, selected_by)
      VALUES (p_main, episode_main, shot_other, 'image', gen_random_uuid(), candidate_image, member_main);
    RAISE EXCEPTION 'Another shot could select this candidate';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO shot_selection_events (project_id, episode_id, shot_id, kind, id, candidate_id, selected_by) VALUES
    (p_main, episode_main, shot_main, 'image', selected_image, candidate_image, member_main),
    (p_main, episode_main, shot_main, 'video', selected_video, candidate_video, member_main);
  BEGIN
    UPDATE shot_selection_events SET candidate_id = candidate_image_alt WHERE id = selected_image;
    RAISE EXCEPTION 'A historical selection event could be overwritten';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  INSERT INTO shot_selections (project_id, episode_id, shot_id, kind, selection_id) VALUES
    (p_main, episode_main, shot_main, 'image', selected_image),
    (p_main, episode_main, shot_main, 'video', selected_video);
  BEGIN
    UPDATE shot_selections SET selection_id = selected_video WHERE shot_id = shot_main AND kind = 'image';
    RAISE EXCEPTION 'Image selection pointer accepted a video event';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO shot_selection_events (project_id, episode_id, shot_id, kind, id, candidate_id, selected_by)
    VALUES (p_main, episode_main, shot_main, 'image', selected_image_alt, candidate_image_alt, member_main);
  UPDATE shot_selections SET selection_id = selected_image_alt WHERE shot_id = shot_main AND kind = 'image';
  INSERT INTO shot_selection_events (project_id, episode_id, shot_id, kind, id, candidate_id, selected_by)
    VALUES (p_main, episode_main, shot_main, 'image', restored_image, candidate_image, member_main);
  UPDATE shot_selections SET selection_id = restored_image WHERE shot_id = shot_main AND kind = 'image';
  IF NOT EXISTS (
    SELECT 1 FROM shot_selections WHERE shot_id = shot_main AND kind = 'image' AND selection_id = restored_image
  ) OR NOT EXISTS (
    SELECT 1 FROM shot_selections WHERE shot_id = shot_main AND kind = 'video' AND selection_id = selected_video
  ) OR (SELECT count(*) FROM shot_selection_events WHERE shot_id = shot_main AND kind = 'image') <> 3 THEN
    RAISE EXCEPTION 'Image rollback did not preserve independent video selection and image history';
  END IF;
  RAISE NOTICE 'PASS generation idempotency, candidate scope and media type, and independent selection rollback';

  INSERT INTO agent_runs (project_id, id, episode_id, script_id, script_version_id, requested_by, idempotency_key, workflow_version)
    VALUES (p_main, run_main, episode_main, script_main, script_v1, member_main, gen_random_uuid(), 1),
           (p_main, gen_random_uuid(), episode_main, script_main, NULL, member_main, gen_random_uuid(), 1);
  INSERT INTO agent_tasks (project_id, run_id, id, role, step_key, state) VALUES
    (p_main, run_main, task_writer, 'writer', 'draft', 'running'),
    (p_main, run_main, task_asset, 'asset', 'assets', 'awaiting_approval'),
    (p_main, run_main, task_reviewer, 'reviewer', 'review', 'ready');
  INSERT INTO agent_task_dependencies (project_id, run_id, task_id, upstream_task_id, requires_approval) VALUES
    (p_main, run_main, task_asset, task_writer, true),
    (p_main, run_main, task_reviewer, task_writer, false);
  BEGIN
    UPDATE agent_task_dependencies SET requires_approval = false
      WHERE project_id = p_main AND run_id = run_main AND task_id = task_asset;
    RAISE EXCEPTION 'The task changed its approval rule after the dependency was recorded';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  INSERT INTO agent_attempts (project_id, run_id, task_id, number, state, lease_token, lease_expires_at)
    VALUES (p_main, run_main, task_writer, 1, 'running', gen_random_uuid(), now() - interval '1 second');
  BEGIN
    INSERT INTO agent_attempts (project_id, run_id, task_id, number, state, lease_token, lease_expires_at)
      VALUES (p_main, run_main, task_writer, 2, 'running', gen_random_uuid(), now() + interval '1 minute');
    RAISE EXCEPTION 'A task accepted overlapping active attempts';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO agent_artifacts (project_id, run_id, producer_task_id, attempt_number, id, kind, schema_version, payload, sha256)
      VALUES (p_main, run_main, task_writer, 1, artifact_pending, 'script_proposal', 1, '{}', repeat('f', 64));
    RAISE EXCEPTION 'A running attempt could publish an artifact';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  UPDATE agent_attempts SET state = 'expired' WHERE task_id = task_writer AND number = 1;
  INSERT INTO agent_attempts (project_id, run_id, task_id, number, state, lease_token, lease_expires_at)
    VALUES (p_main, run_main, task_writer, 2, 'running', gen_random_uuid(), now() + interval '1 minute');
  UPDATE agent_attempts SET state = 'succeeded' WHERE task_id = task_writer AND number = 2;
  INSERT INTO agent_artifacts (project_id, run_id, producer_task_id, attempt_number, id, kind, schema_version, payload, sha256) VALUES
    (p_main, run_main, task_writer, 2, artifact_pending, 'script_proposal', 1, '{}', repeat('f', 64)),
    (p_main, run_main, task_writer, 2, artifact_rejected, 'script_proposal', 1, '{}', repeat('1', 64)),
    (p_main, run_main, task_writer, 2, artifact_approved, 'script_proposal', 1, '{}', repeat('2', 64));
  INSERT INTO review_decisions (project_id, run_id, artifact_id, decision, account_id) VALUES
    (p_main, run_main, artifact_rejected, 'rejected', member_main),
    (p_main, run_main, artifact_approved, 'approved', member_main);
  BEGIN
    INSERT INTO agent_task_inputs (project_id, run_id, task_id, upstream_task_id, artifact_id, requires_approval)
      VALUES (p_main, run_main, task_asset, task_writer, artifact_pending, true);
    RAISE EXCEPTION 'The gated task consumed an artifact before approval';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO agent_task_inputs (project_id, run_id, task_id, upstream_task_id, artifact_id, requires_approval)
      VALUES (p_main, run_main, task_asset, task_writer, artifact_rejected, true);
    RAISE EXCEPTION 'The gated task consumed a rejected artifact';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO agent_task_inputs (project_id, run_id, task_id, upstream_task_id, artifact_id, requires_approval)
      VALUES (p_main, run_main, task_asset, task_writer, artifact_pending, false);
    RAISE EXCEPTION 'The task bypassed a gated dependency by overriding the input flag';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  INSERT INTO agent_task_inputs (project_id, run_id, task_id, upstream_task_id, artifact_id, requires_approval) VALUES
    (p_main, run_main, task_asset, task_writer, artifact_approved, true),
    (p_main, run_main, task_reviewer, task_writer, artifact_pending, false);
  BEGIN
    INSERT INTO agent_task_inputs (project_id, run_id, task_id, upstream_task_id, artifact_id, requires_approval)
      VALUES (p_main, run_main, task_asset, task_writer, artifact_approved, true);
    RAISE EXCEPTION 'A duplicate handoff was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  RAISE NOTICE 'PASS agent attempts, artifact provenance, and approved and preparatory handoffs';
END;
$verify$;

ROLLBACK;
