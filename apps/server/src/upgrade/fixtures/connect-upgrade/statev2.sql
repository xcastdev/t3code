PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE auth_connect_devices (
      proof_key_thumbprint TEXT PRIMARY KEY,
      client_json TEXT,
      approved_at TEXT NOT NULL
    );
CREATE TABLE auth_pairing_links (
      id TEXT PRIMARY KEY,
      credential TEXT NOT NULL UNIQUE,
      method TEXT NOT NULL,
      scopes TEXT NOT NULL,
      subject TEXT NOT NULL,
      label TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      revoked_at TEXT
    , proof_key_thumbprint TEXT, requires_connect_approval INTEGER NOT NULL DEFAULT 0, requested_client_json TEXT, connect_denied INTEGER NOT NULL DEFAULT 0);
CREATE TABLE auth_sessions (
      session_id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      scopes TEXT NOT NULL,
      method TEXT NOT NULL,
      client_label TEXT,
      client_ip_address TEXT,
      client_user_agent TEXT,
      client_device_type TEXT NOT NULL DEFAULT 'unknown',
      client_os TEXT,
      client_browser TEXT,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_connected_at TEXT,
      revoked_at TEXT
    , client_surface TEXT, client_app_version TEXT, proof_key_thumbprint TEXT);
CREATE TABLE "effect_sql_migrations" (
  migration_id integer PRIMARY KEY NOT NULL,
  created_at datetime NOT NULL DEFAULT current_timestamp,
  name VARCHAR(255) NOT NULL
);
CREATE TABLE issue_tracker_bindings (
      project_id TEXT PRIMARY KEY,
      tracker TEXT NOT NULL,
      scope TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  ;
CREATE TABLE mcp_app_model_context (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      server TEXT NOT NULL,
      tool TEXT NOT NULL,
      text TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, item_id)
    );
CREATE TABLE orchestration_command_receipts (
      command_id TEXT PRIMARY KEY,
      aggregate_kind TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      result_sequence INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    , command_type TEXT NOT NULL DEFAULT 'legacy');
CREATE TABLE orchestration_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      aggregate_kind TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      stream_version INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      command_id TEXT,
      causation_event_id TEXT,
      correlation_id TEXT,
      actor_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      metadata_json TEXT NOT NULL
    , application_event_version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE orchestration_v2_command_receipts (
      command_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      command_type TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      result_sequence INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    );
CREATE TABLE "orchestration_v2_effect_outbox" (
      effect_id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      effect_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')
      ),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      available_at TEXT NOT NULL,
      lease_owner TEXT,
      lease_expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      last_error TEXT
    );
CREATE TABLE orchestration_v2_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      command_id TEXT,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider TEXT,
      raw_event_id TEXT,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_legacy_imports (
      thread_id TEXT PRIMARY KEY,
      source_updated_at TEXT NOT NULL,
      shell_imported_at TEXT NOT NULL,
      transcript_imported_at TEXT,
      imported_message_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );
CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    );
CREATE TABLE orchestration_v2_projection_checkpoint_scopes (
      scope_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT NOT NULL,
      parent_scope_id TEXT,
      provider_thread_id TEXT,
      kind TEXT NOT NULL,
      ordinal_within_parent INTEGER NOT NULL,
      advances_app_run_count INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
CREATE TABLE orchestration_v2_projection_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT NOT NULL,
      parent_checkpoint_id TEXT,
      ordinal_within_scope INTEGER NOT NULL,
      app_run_ordinal INTEGER,
      status TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
CREATE TABLE orchestration_v2_projection_context_handoffs (
      context_handoff_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      target_run_id TEXT NOT NULL,
      to_provider_thread_id TEXT NOT NULL,
      strategy TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
CREATE TABLE orchestration_v2_projection_context_transfers (
      context_transfer_id TEXT PRIMARY KEY,
      source_thread_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_run_id TEXT,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      source_provider TEXT,
      target_provider TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , source_provider_instance_id TEXT, target_provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , search_text TEXT);
CREATE TABLE orchestration_v2_projection_metadata (
      projection_name TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      last_sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
CREATE TABLE orchestration_v2_projection_nodes (
      node_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT,
      root_node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      runtime_request_id TEXT,
      checkpoint_scope_id TEXT,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
CREATE TABLE orchestration_v2_projection_plans (
      plan_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
CREATE TABLE orchestration_v2_projection_provider_session_bindings (
      provider_session_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      PRIMARY KEY (provider_session_id, thread_id)
    );
CREATE TABLE orchestration_v2_projection_provider_sessions (
      provider_session_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      owner_node_id TEXT,
      provider TEXT NOT NULL,
      provider_session_id TEXT,
      status TEXT NOT NULL,
      first_run_ordinal INTEGER,
      last_run_ordinal INTEGER,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      run_attempt_id TEXT,
      ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
CREATE TABLE orchestration_v2_projection_run_attempts (
      attempt_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_ordinal INTEGER NOT NULL,
      root_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      provider_turn_id TEXT,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    , provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      provider_turn_id TEXT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      payload_json TEXT NOT NULL
    );
CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      child_thread_id TEXT,
      origin TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT, completion_delivery_state TEXT);
CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    , provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_turn_item_counts (
      thread_id TEXT NOT NULL,
      run_key TEXT NOT NULL,
      item_count INTEGER NOT NULL,
      PRIMARY KEY (thread_id, run_key)
    ) WITHOUT ROWID
  ;
CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , inline_work_output INTEGER NOT NULL DEFAULT 0);
CREATE TABLE orchestration_v2_thread_launch_workflows (
      command_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      status TEXT NOT NULL,
      title TEXT NOT NULL,
      worktree_path TEXT,
      branch TEXT,
      setup_committed INTEGER NOT NULL DEFAULT 0,
      thread_committed INTEGER NOT NULL DEFAULT 0,
      message_committed INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
CREATE TABLE orchestration_v2_turn_item_positions (
      thread_id TEXT NOT NULL,
      turn_item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      PRIMARY KEY (thread_id, turn_item_id),
      UNIQUE (thread_id, ordinal)
    );
CREATE TABLE peer_environment_links (
      environment_id TEXT PRIMARY KEY,
      secret_name TEXT NOT NULL,
      label TEXT NOT NULL,
      urls_json TEXT NOT NULL,
      access TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_reached_at TEXT,
      last_error TEXT
    , fenced INTEGER NOT NULL DEFAULT 0);
CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , default_model_selection_json TEXT, default_thread_env_mode TEXT, favicon_path TEXT, auto_pull INTEGER NOT NULL DEFAULT 0, project_icon_json TEXT, pinned_at TEXT, archived_at TEXT, has_custom_title INTEGER NOT NULL DEFAULT 0);
CREATE TABLE projection_thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      is_streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , attachments_json TEXT, context_json TEXT);
CREATE TABLE projection_thread_pull_requests (
      thread_id TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      url TEXT NOT NULL,
      source TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      snapshot_json TEXT,
      stack_json TEXT,
      PRIMARY KEY (thread_id, host, repository, number)
    );
CREATE TABLE projection_thread_sessions (
      thread_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      provider_name TEXT,
      provider_session_id TEXT,
      provider_thread_id TEXT,
      active_turn_id TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    , runtime_mode TEXT NOT NULL DEFAULT 'full-access', provider_instance_id TEXT);
CREATE TABLE projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      branch TEXT,
      worktree_path TEXT,
      latest_turn_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , runtime_mode TEXT NOT NULL DEFAULT 'full-access', interaction_mode TEXT NOT NULL DEFAULT 'default', model_selection_json TEXT, archived_at TEXT, latest_user_message_at TEXT, pending_approval_count INTEGER NOT NULL DEFAULT 0, pending_user_input_count INTEGER NOT NULL DEFAULT 0, has_actionable_proposed_plan INTEGER NOT NULL DEFAULT 0, settled_override TEXT, settled_at TEXT, snoozed_until TEXT, snoozed_at TEXT, title_regeneration_request_id TEXT, title_regeneration_started_at TEXT, pinned_at TEXT, pin_order_key TEXT, linked_pull_request_json TEXT, unsettled_at TEXT, branch_pull_request_json TEXT, active_order_key TEXT, title_state_json TEXT, auto_settle_disabled_at TEXT);
CREATE TABLE provider_session_runtime (
      thread_id TEXT PRIMARY KEY,
      provider_name TEXT NOT NULL,
      adapter_key TEXT NOT NULL,
      runtime_mode TEXT NOT NULL DEFAULT 'full-access',
      status TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resume_cursor_json TEXT,
      runtime_payload_json TEXT
    , provider_instance_id TEXT);
CREATE TABLE pull_request_files_viewed (
      provider TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      viewer TEXT NOT NULL,
      path TEXT NOT NULL,
      revision TEXT,
      viewed_at TEXT NOT NULL,
      PRIMARY KEY (provider, host, repository, number, viewer, path)
    ) WITHOUT ROWID
  ;
CREATE TABLE pull_request_review_guides (
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      guide_json TEXT NOT NULL,
      PRIMARY KEY (host, repository, number)
    ) WITHOUT ROWID
  ;
CREATE TABLE scheduled_task_webhook_deliveries (
      delivery_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      received_at TEXT NOT NULL,
      method TEXT NOT NULL,
      query TEXT NOT NULL,
      headers_json TEXT NOT NULL,
      body TEXT NOT NULL,
      body_bytes INTEGER NOT NULL,
      body_truncated INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      signature_verified INTEGER NOT NULL,
      missing_fields_json TEXT NOT NULL,
      rendered_prompt TEXT,
      error TEXT
    );
CREATE TABLE scheduled_task_webhook_pending (
    delivery_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    coalesce_key TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    task_json TEXT NOT NULL,
    request_json TEXT NOT NULL,
    delivery_ids_json TEXT NOT NULL
  , rendered_prompt TEXT);
CREATE TABLE scheduled_task_webhook_relay_deliveries (
      relay_delivery_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      seen_at TEXT NOT NULL
    );
CREATE TABLE scheduled_task_webhook_relay_receipts (
    relay_issuer TEXT NOT NULL,
    relay_delivery_id TEXT NOT NULL,
    hook_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    result_json TEXT NOT NULL,
    work_delivery_id TEXT,
    PRIMARY KEY (relay_issuer, relay_delivery_id)
  );
CREATE TABLE scheduled_task_webhook_replay_keys (
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    replay_key TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, replay_key)
  );
CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      schedule_json TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT,
      workspace_strategy_json TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      created_by TEXT NOT NULL,
      creation_source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      next_run_at TEXT,
      last_run_at TEXT,
      last_run_status TEXT NOT NULL,
      last_run_error TEXT,
      run_count INTEGER NOT NULL
    , webhook_token TEXT, webhook_secret TEXT, last_run_webhook_delivery_id TEXT, thread_mode TEXT NOT NULL DEFAULT 'new_thread');
CREATE TABLE t3_workflow_v2_admission_controls (
    control_id TEXT PRIMARY KEY,
    admission_id TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
CREATE TABLE t3_workflow_v2_assistant_admissions (
      thread_id TEXT NOT NULL, run_id TEXT NOT NULL, assistant_id TEXT NOT NULL,
      configuration_revision INTEGER NOT NULL, configuration_json TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY(thread_id,run_id)
    );
CREATE TABLE t3_workflow_v2_assistant_commands (
      environment_id TEXT NOT NULL, command_id TEXT NOT NULL,
      assistant_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      PRIMARY KEY(environment_id,command_id)
    );
CREATE TABLE t3_workflow_v2_assistant_memory_epochs (environment_id TEXT NOT NULL, assistant_id TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(environment_id,assistant_id));
CREATE TABLE t3_workflow_v2_assistant_memory_forget_fences (environment_id TEXT NOT NULL, assistant_id TEXT NOT NULL, forgotten_at TEXT NOT NULL, PRIMARY KEY(environment_id,assistant_id));
CREATE TABLE t3_workflow_v2_assistant_memory_receipts (environment_id TEXT NOT NULL, assistant_id TEXT NOT NULL, message_id TEXT NOT NULL, revision INTEGER NOT NULL, content_hash TEXT NOT NULL, evidence_json TEXT NOT NULL, source_json TEXT NOT NULL, reteach INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(environment_id,assistant_id,message_id,revision));
CREATE TABLE t3_workflow_v2_assistant_routine_fires (
      fire_key TEXT PRIMARY KEY, task_id TEXT NOT NULL,
      environment_id TEXT NOT NULL, assistant_id TEXT NOT NULL,
      thread_id TEXT NOT NULL, configuration_revision INTEGER NOT NULL,
      trigger_kind TEXT NOT NULL, trigger_identity TEXT NOT NULL,
      command_id TEXT NOT NULL UNIQUE, message_id TEXT NOT NULL UNIQUE, prompt_hash TEXT NOT NULL,
      started_at TEXT NOT NULL, dispatched INTEGER NOT NULL DEFAULT 0,
      UNIQUE(task_id,trigger_kind,trigger_identity)
    );
CREATE TABLE t3_workflow_v2_assistant_routines (
      task_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, assistant_id TEXT NOT NULL,
      project_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      configuration_revision INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
    );
CREATE TABLE t3_workflow_v2_assistants (
      environment_id TEXT NOT NULL, assistant_id TEXT NOT NULL,
      project_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      owner_revision INTEGER NOT NULL, configuration_revision INTEGER NOT NULL,
      lifecycle TEXT NOT NULL, provisioning_state TEXT NOT NULL, workspace_root TEXT,
      create_command_id TEXT NOT NULL, payload_json TEXT NOT NULL,
      PRIMARY KEY(environment_id,assistant_id),
      UNIQUE(environment_id,project_id), UNIQUE(environment_id,thread_id),
      UNIQUE(environment_id,create_command_id)
    );
CREATE TABLE t3_workflow_v2_delivery_operations (operation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, gate_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('create-pr','merge')), decision_hash TEXT NOT NULL, stage TEXT NOT NULL CHECK(stage IN ('approved','claimed','uncertain','confirmed')), payload_json TEXT NOT NULL, UNIQUE(kind,decision_hash), UNIQUE(project_id,task_id,kind,gate_id));
CREATE TABLE t3_workflow_v2_delivery_previews (project_id TEXT NOT NULL, task_id TEXT NOT NULL, command_id TEXT PRIMARY KEY, request_json TEXT NOT NULL, gate_id TEXT NOT NULL, base_ref TEXT NOT NULL);
CREATE TABLE t3_workflow_v2_external_notification_occurrences (
      environment_id TEXT NOT NULL,
      occurrence_id TEXT NOT NULL,
      destination_id TEXT NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY(environment_id,occurrence_id,destination_id)
    );
CREATE TABLE t3_workflow_v2_external_notifications (fact_id TEXT NOT NULL, destination_id TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(fact_id,destination_id));
CREATE TABLE t3_workflow_v2_history_archive_attachments (archive_id TEXT NOT NULL, attachment_id TEXT NOT NULL, PRIMARY KEY(archive_id,attachment_id));
CREATE TABLE t3_workflow_v2_history_archive_refs (archive_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, cwd TEXT NOT NULL, source_ref TEXT NOT NULL, retained_ref TEXT NOT NULL, commit_oid TEXT, PRIMARY KEY(archive_id,checkpoint_id));
CREATE TABLE t3_workflow_v2_history_archive_rows (archive_id TEXT NOT NULL, position INTEGER NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL, source_order TEXT NOT NULL, run_id TEXT, item_type TEXT, message_id TEXT, fragment INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(archive_id,position));
CREATE TABLE t3_workflow_v2_history_archives (archive_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, reason TEXT NOT NULL, operation_json TEXT, state TEXT NOT NULL CHECK(state IN ('preparing','ready','executing','completed','releasing','released')), created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE t3_workflow_v2_instruction_deliveries (
    run_attempt_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    provider_thread_id TEXT NOT NULL,
    provider_session_id TEXT NOT NULL,
    run_ordinal INTEGER NOT NULL,
    requested_snapshot_json TEXT NOT NULL,
    applied_snapshot_json TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending', 'applied', 'blocked')),
    reason TEXT,
    created_at TEXT NOT NULL,
    applied_at TEXT
  );
CREATE TABLE t3_workflow_v2_issue_bindings (
      project_id TEXT NOT NULL,
      host TEXT NOT NULL,
      repository_node_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (project_id, host, repository_node_id)
    ) WITHOUT ROWID;
CREATE TABLE t3_workflow_v2_issue_pages (
      project_id TEXT NOT NULL,
      host TEXT NOT NULL,
      repository_node_id TEXT NOT NULL,
      binding_revision INTEGER NOT NULL,
      request_hash TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (project_id, host, repository_node_id)
    ) WITHOUT ROWID;
CREATE TABLE t3_workflow_v2_mcp_catalog_aliases (
    catalog_session_id TEXT PRIMARY KEY,
    aliases_json TEXT NOT NULL
  );
CREATE TABLE t3_workflow_v2_mcp_catalog_scopes (
    scope TEXT NOT NULL CHECK(scope IN ('global','project')),
    scope_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision >= 0),
    definitions_json TEXT NOT NULL,
    overrides_json TEXT NOT NULL,
    PRIMARY KEY(scope, scope_id)
  );
CREATE TABLE t3_workflow_v2_mcp_catalog_sessions (
    catalog_session_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    definitions_json TEXT NOT NULL,
    overrides_json TEXT NOT NULL,
    pending_apply INTEGER NOT NULL CHECK(pending_apply IN (0,1))
  );
CREATE TABLE t3_workflow_v2_memory_cleanup (
 id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
 owner_revision INTEGER NOT NULL, source_id TEXT NOT NULL, source_revision INTEGER NOT NULL,
 generation INTEGER NOT NULL, content_hash TEXT NOT NULL, status TEXT NOT NULL,
 payload_json TEXT NOT NULL
);
CREATE TABLE t3_workflow_v2_memory_configuration (
 environment_id TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
 owner_revision INTEGER NOT NULL, payload_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(environment_id,owner_kind,owner_id,owner_revision)
);
CREATE TABLE t3_workflow_v2_memory_fact_tombstones (environment_id TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, fact_key TEXT NOT NULL, fingerprint TEXT NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY(environment_id,owner_kind,owner_id,fact_key,fingerprint,source_id));
CREATE TABLE t3_workflow_v2_memory_forgotten (
 environment_id TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
 source_id TEXT NOT NULL, content_hash TEXT NOT NULL, payload_json TEXT NOT NULL,
 PRIMARY KEY(environment_id,owner_kind,owner_id,source_id,content_hash)
);
CREATE TABLE t3_workflow_v2_memory_grants (
 id TEXT PRIMARY KEY, environment_id TEXT NOT NULL,
 owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, owner_revision INTEGER NOT NULL,
 source_id TEXT NOT NULL, source_revision INTEGER NOT NULL,
 recipient_kind TEXT NOT NULL, recipient_id TEXT NOT NULL, recipient_revision INTEGER NOT NULL,
 revoked_at TEXT, payload_json TEXT NOT NULL
);
CREATE TABLE t3_workflow_v2_memory_observations (
 operation_key TEXT NOT NULL, observation_key TEXT NOT NULL, environment_id TEXT NOT NULL,
 owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, owner_revision INTEGER NOT NULL,
 source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, generation INTEGER NOT NULL,
 content_hash TEXT NOT NULL, body TEXT NOT NULL, quote TEXT NOT NULL, source_start INTEGER NOT NULL,
 source_end INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'current', body_hash TEXT NOT NULL DEFAULT '', PRIMARY KEY(operation_key,observation_key)
);
CREATE TABLE t3_workflow_v2_memory_owners (
 environment_id TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
 revision INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(environment_id,owner_kind,owner_id)
);
CREATE TABLE t3_workflow_v2_memory_processing (
 operation_key TEXT PRIMARY KEY, environment_id TEXT NOT NULL, owner_kind TEXT NOT NULL,
 owner_id TEXT NOT NULL, owner_revision INTEGER NOT NULL, source_id TEXT NOT NULL,
 source_revision INTEGER NOT NULL, generation INTEGER NOT NULL, content_hash TEXT NOT NULL,
 operation TEXT NOT NULL, status TEXT NOT NULL, input_json TEXT NOT NULL,
 result_json TEXT, destination_json TEXT, index_json TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE t3_workflow_v2_memory_sources (
 environment_id TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
 source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, generation INTEGER NOT NULL,
 owner_revision INTEGER NOT NULL, content_hash TEXT NOT NULL, status TEXT NOT NULL,
 work_kind TEXT NOT NULL, work_id TEXT NOT NULL, work_revision INTEGER NOT NULL,
 task_id TEXT NOT NULL, payload_json TEXT NOT NULL,
 PRIMARY KEY(environment_id,owner_kind,owner_id,source_id,source_revision,generation)
);
CREATE TABLE t3_workflow_v2_migrations (
    migration_id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
CREATE TABLE t3_workflow_v2_project_terminals (
    project_id TEXT NOT NULL,
    terminal_id TEXT NOT NULL,
    generation TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY(project_id, terminal_id)
  );
CREATE TABLE t3_workflow_v2_run_admissions (
    admission_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    root_id TEXT NOT NULL,
    root_task_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    run_attempt_id TEXT,
    generation INTEGER NOT NULL,
    fence INTEGER NOT NULL,
    command_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('prepared', 'queued', 'admitted', 'launched', 'stopping', 'settled')),
    depth INTEGER NOT NULL,
    writable INTEGER NOT NULL,
    root_deadline TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    control_id TEXT,
    control_thread_id TEXT,
    snapshot_json TEXT NOT NULL,
    limits_json TEXT NOT NULL,
    parent_admission_id TEXT,
    uncertain INTEGER NOT NULL DEFAULT 0,
    native_terminal INTEGER NOT NULL DEFAULT 0,
    UNIQUE(thread_id, run_id)
  );
CREATE TABLE t3_workflow_v2_skill_catalog_revision (
    id INTEGER PRIMARY KEY CHECK(id=1),
    revision INTEGER NOT NULL CHECK(revision >= 0)
  );
CREATE TABLE t3_workflow_v2_skill_instruction_resources (
    resource_revision TEXT PRIMARY KEY,
    catalog_revision INTEGER NOT NULL CHECK(catalog_revision >= 0),
    resources_json TEXT NOT NULL
  );
CREATE TABLE t3_workflow_v2_skill_session_overlays (
    thread_id TEXT NOT NULL,
    provider_instance_id TEXT NOT NULL,
    skill_key TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    PRIMARY KEY(thread_id,provider_instance_id,skill_key)
  );
CREATE TABLE t3_workflow_v2_team_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  binding_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL UNIQUE,
  generation INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  request_json TEXT NOT NULL,
  assignment TEXT NOT NULL,
  result_json TEXT NOT NULL,
  stage TEXT NOT NULL CHECK(stage IN ('reserved','uncertain','observed','stopping','settled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE t3_workflow_v2_team_records (
    record_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    task_id TEXT,
    revision INTEGER NOT NULL,
    payload_json TEXT NOT NULL
  );
CREATE TABLE t3_workflow_v2_team_reviews(environment_id TEXT NOT NULL,project_id TEXT NOT NULL,review_binding_id TEXT NOT NULL,snapshot_json TEXT NOT NULL,snapshot_hash TEXT NOT NULL,completion_json TEXT,proposal_json TEXT,PRIMARY KEY(environment_id,project_id,review_binding_id));
CREATE TABLE t3_workflow_v2_terminal_completions (
    project_id TEXT NOT NULL,
    terminal_id TEXT NOT NULL,
    generation TEXT NOT NULL,
    recipient_thread_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    authority_json TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('subscribed', 'pending', 'delivered', 'unknown', 'cancelled')),
    PRIMARY KEY(project_id, terminal_id, generation, recipient_thread_id)
  );
CREATE TABLE t3_workflow_v2_terminal_exits (
    project_id TEXT NOT NULL,
    terminal_id TEXT NOT NULL,
    generation TEXT NOT NULL,
    terminal_json TEXT NOT NULL,
    PRIMARY KEY(project_id,terminal_id,generation)
  );
CREATE TABLE t3_workflow_v2_verification_jobs (project_id TEXT NOT NULL, job_id TEXT NOT NULL, manifest_hash TEXT NOT NULL, manifest_json TEXT NOT NULL, runtime_files_json TEXT NOT NULL, stage TEXT NOT NULL CHECK(stage IN ('prepared','claimed','finished','applied')), claim_id TEXT, result_json TEXT, PRIMARY KEY(project_id,job_id));
CREATE TABLE t3_workflow_v2_work_activity (
      activity_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT,
      attempt_id TEXT,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail TEXT,
      occurred_at TEXT NOT NULL,
      revision INTEGER NOT NULL,
      attribution_json TEXT
    );
CREATE TABLE t3_workflow_v2_work_attempts (
      attempt_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      state TEXT NOT NULL,
      lease_token TEXT,
      leased_until TEXT,
      started_at TEXT,
      ended_at TEXT,
      failure_kind TEXT,
      failure_reason TEXT,
      failure_evidence_ids_json TEXT NOT NULL DEFAULT '[]',
      failure_resolved_at TEXT,
      failure_resolution_reason TEXT,
      failure_resolution_evidence_ids_json TEXT NOT NULL DEFAULT '[]',
      failure_resolution_attribution_json TEXT,
      checkpoint_ids_json TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      attribution_json TEXT
    );
CREATE TABLE t3_workflow_v2_work_attention (
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      detail TEXT,
      seen_at TEXT,
      resolved_at TEXT,
      revision INTEGER NOT NULL,
      PRIMARY KEY (project_id, task_id)
    );
CREATE TABLE t3_workflow_v2_work_blockers (
      blocker_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      resolver TEXT NOT NULL,
      reference_ids_json TEXT NOT NULL,
      attention INTEGER NOT NULL,
      resolved_at TEXT,
      revision INTEGER NOT NULL,
      attribution_json TEXT
    );
CREATE TABLE t3_workflow_v2_work_changed_fts (record_kind TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY(record_kind, record_id)) WITHOUT ROWID;
CREATE TABLE t3_workflow_v2_work_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      ref TEXT,
      captured_at TEXT NOT NULL,
      revision INTEGER NOT NULL,
      attribution_json TEXT
    );
CREATE TABLE t3_workflow_v2_work_command_receipts (project_id TEXT NOT NULL, command_id TEXT NOT NULL, payload_fingerprint TEXT NOT NULL, actor_kind TEXT, actor_id TEXT, source_kind TEXT, source_id TEXT, event_ids_json TEXT NOT NULL, created_at TEXT NOT NULL, result_json TEXT, PRIMARY KEY (project_id, command_id));
CREATE TABLE t3_workflow_v2_work_comments (
      comment_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revision INTEGER NOT NULL,
      attribution_json TEXT
    );
CREATE TABLE t3_workflow_v2_work_criteria (
      criterion_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      description TEXT NOT NULL,
      required INTEGER NOT NULL,
      status TEXT NOT NULL,
      satisfied_by_evidence_ids_json TEXT NOT NULL,
      waiver_json TEXT,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
CREATE TABLE t3_workflow_v2_work_decisions (
      decision_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      state TEXT NOT NULL,
      supersedes_decision_id TEXT,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      attribution_json TEXT,
      rejection_reason TEXT,
      rejected_at TEXT,
      state_transition_attribution_json TEXT
    );
CREATE TABLE t3_workflow_v2_work_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      command_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      UNIQUE (project_id, event_id)
    );
CREATE TABLE t3_workflow_v2_work_evidence (
      evidence_id TEXT PRIMARY KEY,
      scope_hash TEXT,
      output_artifact_ids_json TEXT,
      project_id TEXT NOT NULL,
      task_id TEXT,
      criterion_id TEXT,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail TEXT,
      uri TEXT,
      recorded_at TEXT NOT NULL,
      revision INTEGER NOT NULL,
      attribution_json TEXT
    );
CREATE TABLE t3_workflow_v2_work_knowledge (
      knowledge_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      supersedes_knowledge_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      attribution_json TEXT
    );
CREATE TABLE t3_workflow_v2_work_projection_state (
      projector TEXT PRIMARY KEY,
      last_applied_sequence INTEGER NOT NULL DEFAULT 0,
      rebuild_generation INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
CREATE TABLE t3_workflow_v2_work_reducer_checkpoints (project_id TEXT PRIMARY KEY, last_sequence INTEGER NOT NULL, state_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE t3_workflow_v2_work_relationships (
      relationship_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      from_task_id TEXT NOT NULL,
      to_task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      attribution_json TEXT
    );
CREATE VIRTUAL TABLE t3_workflow_v2_work_search_fts USING fts5(
      project_id UNINDEXED,
      record_kind UNINDEXED,
      record_id UNINDEXED,
      title,
      body,
      provenance_json UNINDEXED,
      revision UNINDEXED,
      tokenize = 'unicode61'
    );
CREATE TABLE t3_workflow_v2_work_tasks (
      task_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT,
      state TEXT NOT NULL,
      specification_json TEXT,
      assignee_json TEXT,
      watchers_json TEXT NOT NULL DEFAULT '[]',
      approval_json TEXT,
      revision INTEGER NOT NULL,
      spec_revision INTEGER NOT NULL,
      active_attempt_id TEXT,
      failure_kind TEXT,
      blocker_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      canceled_at TEXT,
      attribution_json TEXT
    );
CREATE INDEX idx_auth_pairing_links_active
    ON auth_pairing_links(revoked_at, consumed_at, expires_at)
  ;
CREATE INDEX idx_auth_sessions_active
    ON auth_sessions(revoked_at, expires_at, issued_at)
  ;
CREATE INDEX idx_orch_command_receipts_aggregate
    ON orchestration_command_receipts(aggregate_kind, aggregate_id)
  ;
CREATE INDEX idx_orch_command_receipts_sequence
    ON orchestration_command_receipts(result_sequence)
  ;
CREATE INDEX idx_orch_events_command_id
    ON orchestration_events(command_id)
  ;
CREATE INDEX idx_orch_events_stream_sequence
    ON orchestration_events(aggregate_kind, stream_id, sequence)
  ;
CREATE UNIQUE INDEX idx_orch_events_stream_version
    ON orchestration_events(aggregate_kind, stream_id, stream_version)
  ;
CREATE INDEX idx_orchestration_events_agent_stream_sequence
    ON orchestration_events(stream_id, sequence)
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'
  ;
CREATE INDEX idx_orchestration_events_application_high_water
    ON orchestration_events(sequence)
    WHERE aggregate_kind = 'project'
      OR (application_event_version = 2 AND aggregate_kind = 'thread')
  ;
CREATE INDEX idx_orchestration_events_application_sequence
    ON orchestration_events(application_event_version, sequence)
  ;
CREATE INDEX idx_projection_projects_updated_at
    ON projection_projects(updated_at)
  ;
CREATE INDEX idx_projection_projects_workspace_root_deleted_at
    ON projection_projects(workspace_root, deleted_at)
  ;
CREATE INDEX idx_projection_thread_messages_thread_created_id
    ON projection_thread_messages(thread_id, created_at, message_id)
  ;
CREATE INDEX idx_projection_thread_pull_requests_pr
    ON projection_thread_pull_requests(host, repository, number)
  ;
CREATE INDEX idx_projection_thread_sessions_instance
    ON projection_thread_sessions(provider_instance_id)
  ;
CREATE INDEX idx_projection_thread_sessions_provider_session
    ON projection_thread_sessions(provider_session_id)
  ;
CREATE INDEX idx_projection_threads_project_archived_at
    ON projection_threads(project_id, archived_at)
  ;
CREATE INDEX idx_projection_threads_project_deleted_created
    ON projection_threads(project_id, deleted_at, created_at)
  ;
CREATE INDEX idx_projection_threads_shell_active
    ON projection_threads(deleted_at, archived_at, project_id, created_at, thread_id)
  ;
CREATE INDEX idx_projection_threads_shell_archived
    ON projection_threads(deleted_at, archived_at, project_id, thread_id)
  ;
CREATE INDEX idx_provider_session_runtime_instance
    ON provider_session_runtime(provider_instance_id)
  ;
CREATE INDEX idx_provider_session_runtime_provider
    ON provider_session_runtime(provider_name)
  ;
CREATE INDEX idx_provider_session_runtime_status
    ON provider_session_runtime(status)
  ;
CREATE INDEX idx_scheduled_task_webhook_deliveries_task
    ON scheduled_task_webhook_deliveries(task_id, received_at)
  ;
CREATE INDEX idx_scheduled_task_webhook_relay_deliveries_seen
    ON scheduled_task_webhook_relay_deliveries(seen_at)
  ;
CREATE INDEX idx_scheduled_tasks_due
    ON scheduled_tasks(enabled, next_run_at)
    WHERE enabled = 1 AND next_run_at IS NOT NULL
  ;
CREATE INDEX idx_scheduled_tasks_project
    ON scheduled_tasks(project_id, updated_at)
  ;
CREATE INDEX idx_webhook_pending_due ON scheduled_task_webhook_pending(state, due_at);
CREATE UNIQUE INDEX idx_webhook_pending_key
    ON scheduled_task_webhook_pending(task_id, coalesce_key) WHERE state = 'pending';
CREATE INDEX idx_webhook_relay_receipt_expiry
    ON scheduled_task_webhook_relay_receipts(expires_at);
CREATE INDEX idx_webhook_replay_delivery ON scheduled_task_webhook_replay_keys(delivery_id);
CREATE INDEX idx_webhook_replay_expiry ON scheduled_task_webhook_replay_keys(expires_at);
CREATE INDEX orchestration_events_v2_created_threads_idx
    ON orchestration_events(stream_id)
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND event_type = 'thread.created'
  ;
CREATE INDEX orchestration_v2_command_receipts_thread_sequence_idx ON orchestration_v2_command_receipts(thread_id, result_sequence);
CREATE INDEX orchestration_v2_effect_outbox_claim_idx
    ON orchestration_v2_effect_outbox(status, available_at, lease_expires_at, created_at)
  ;
CREATE INDEX orchestration_v2_effect_outbox_command_idx
    ON orchestration_v2_effect_outbox(command_id, effect_id)
  ;
CREATE INDEX orchestration_v2_effect_outbox_thread_status_idx
    ON orchestration_v2_effect_outbox(thread_id, status, effect_type)
  ;
CREATE INDEX orchestration_v2_events_command_idx ON orchestration_v2_events(command_id, sequence);
CREATE INDEX orchestration_v2_events_instance_sequence_idx ON orchestration_v2_events(provider_instance_id, sequence);
CREATE INDEX orchestration_v2_events_node_sequence_idx ON orchestration_v2_events(node_id, sequence);
CREATE INDEX orchestration_v2_events_raw_event_idx ON orchestration_v2_events(raw_event_id);
CREATE INDEX orchestration_v2_events_run_sequence_idx ON orchestration_v2_events(run_id, sequence);
CREATE INDEX orchestration_v2_events_thread_sequence_idx ON orchestration_v2_events(thread_id, sequence);
CREATE INDEX orchestration_v2_events_thread_type_sequence_idx ON orchestration_v2_events(thread_id, event_type, sequence);
CREATE INDEX orchestration_v2_legacy_imports_pending_transcript_idx
    ON orchestration_v2_legacy_imports(transcript_imported_at, shell_imported_at, thread_id)
  ;
CREATE INDEX orchestration_v2_projection_checkpoint_scopes_parent_idx ON orchestration_v2_projection_checkpoint_scopes(parent_scope_id);
CREATE INDEX orchestration_v2_projection_checkpoint_scopes_thread_idx ON orchestration_v2_projection_checkpoint_scopes(thread_id);
CREATE INDEX orchestration_v2_projection_checkpoints_parent_idx ON orchestration_v2_projection_checkpoints(parent_checkpoint_id);
CREATE UNIQUE INDEX orchestration_v2_projection_checkpoints_scope_ordinal_idx ON orchestration_v2_projection_checkpoints(scope_id, ordinal_within_scope);
CREATE INDEX orchestration_v2_projection_checkpoints_thread_idx ON orchestration_v2_projection_checkpoints(thread_id);
CREATE INDEX orchestration_v2_projection_context_handoffs_target_run_idx ON orchestration_v2_projection_context_handoffs(target_run_id);
CREATE INDEX orchestration_v2_projection_context_handoffs_thread_idx ON orchestration_v2_projection_context_handoffs(thread_id);
CREATE INDEX orchestration_v2_projection_context_transfers_source_thread_status_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, status)
  ;
CREATE INDEX orchestration_v2_projection_context_transfers_target_run_idx ON orchestration_v2_projection_context_transfers(target_run_id);
CREATE INDEX orchestration_v2_projection_context_transfers_target_thread_idx ON orchestration_v2_projection_context_transfers(target_thread_id, status);
CREATE INDEX orchestration_v2_projection_messages_latest_user_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user'
  ;
CREATE INDEX orchestration_v2_projection_messages_node_idx ON orchestration_v2_projection_messages(node_id);
CREATE INDEX orchestration_v2_projection_messages_run_idx ON orchestration_v2_projection_messages(run_id);
CREATE INDEX orchestration_v2_projection_messages_thread_created_idx ON orchestration_v2_projection_messages(thread_id, created_at, message_id);
CREATE INDEX orchestration_v2_projection_nodes_live_idx
    ON orchestration_v2_projection_nodes(thread_id)
    WHERE status IN ('pending', 'starting', 'running', 'waiting')
  ;
CREATE INDEX orchestration_v2_projection_nodes_parent_idx ON orchestration_v2_projection_nodes(parent_node_id);
CREATE INDEX orchestration_v2_projection_nodes_provider_turn_idx ON orchestration_v2_projection_nodes(provider_turn_id);
CREATE INDEX orchestration_v2_projection_nodes_settled_leaf_idx
    ON orchestration_v2_projection_nodes(
      thread_id,
      (kind IN ('tool_call', 'assistant_message', 'reasoning')
        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
        AND run_id IS NOT NULL)
    )
  ;
CREATE INDEX orchestration_v2_projection_nodes_thread_run_idx ON orchestration_v2_projection_nodes(thread_id, run_id);
CREATE INDEX orchestration_v2_projection_plans_run_idx ON orchestration_v2_projection_plans(run_id);
CREATE INDEX orchestration_v2_projection_plans_thread_idx ON orchestration_v2_projection_plans(thread_id);
CREATE INDEX orchestration_v2_projection_provider_session_bindings_thread_idx
    ON orchestration_v2_projection_provider_session_bindings(thread_id)
  ;
CREATE INDEX orchestration_v2_projection_provider_sessions_instance_status_idx ON orchestration_v2_projection_provider_sessions(provider_instance_id, status);
CREATE INDEX orchestration_v2_projection_provider_sessions_provider_status_idx ON orchestration_v2_projection_provider_sessions(provider, status);
CREATE INDEX orchestration_v2_projection_provider_sessions_thread_idx ON orchestration_v2_projection_provider_sessions(thread_id);
CREATE INDEX orchestration_v2_projection_provider_threads_instance_status_idx ON orchestration_v2_projection_provider_threads(provider_instance_id, status);
CREATE INDEX orchestration_v2_projection_provider_threads_owner_idx ON orchestration_v2_projection_provider_threads(owner_node_id);
CREATE INDEX orchestration_v2_projection_provider_threads_pending_tasks_idx
    ON orchestration_v2_projection_provider_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
      ELSE 0 END
  ;
CREATE INDEX orchestration_v2_projection_provider_threads_session_idx ON orchestration_v2_projection_provider_threads(provider_session_id);
CREATE INDEX orchestration_v2_projection_provider_threads_thread_idx ON orchestration_v2_projection_provider_threads(thread_id);
CREATE INDEX orchestration_v2_projection_provider_turns_attempt_idx
    ON orchestration_v2_projection_provider_turns(run_attempt_id)
  ;
CREATE INDEX orchestration_v2_projection_provider_turns_thread_idx ON orchestration_v2_projection_provider_turns(thread_id);
CREATE UNIQUE INDEX orchestration_v2_projection_provider_turns_thread_ordinal_idx ON orchestration_v2_projection_provider_turns(provider_thread_id, ordinal);
CREATE INDEX orchestration_v2_projection_requests_recovery_idx
    ON orchestration_v2_projection_runtime_requests(thread_id)
    WHERE status = 'pending'
  ;
CREATE UNIQUE INDEX orchestration_v2_projection_run_attempts_run_ordinal_idx ON orchestration_v2_projection_run_attempts(run_id, attempt_ordinal);
CREATE INDEX orchestration_v2_projection_run_attempts_thread_idx ON orchestration_v2_projection_run_attempts(thread_id, run_id);
CREATE INDEX orchestration_v2_projection_runs_delegated_delivery_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
      ELSE 0 END
  ;
CREATE INDEX orchestration_v2_projection_runs_last_executed_idx
    ON orchestration_v2_projection_runs(
      thread_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
    )
    WHERE status <> 'queued'
      AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
  ;
CREATE INDEX orchestration_v2_projection_runs_provider_thread_idx ON orchestration_v2_projection_runs(provider_thread_id);
CREATE INDEX orchestration_v2_projection_runs_recovery_idx
    ON orchestration_v2_projection_runs(status, thread_id)
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
  ;
CREATE INDEX orchestration_v2_projection_runs_run_status_idx
    ON orchestration_v2_projection_runs(run_id, status)
  ;
CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal);
CREATE INDEX orchestration_v2_projection_runs_thread_status_idx ON orchestration_v2_projection_runs(thread_id, status);
CREATE INDEX orchestration_v2_projection_runtime_requests_provider_turn_idx ON orchestration_v2_projection_runtime_requests(provider_turn_id);
CREATE INDEX orchestration_v2_projection_runtime_requests_thread_status_idx ON orchestration_v2_projection_runtime_requests(thread_id, status);
CREATE INDEX orchestration_v2_projection_subagents_child_thread_idx ON orchestration_v2_projection_subagents(child_thread_id);
CREATE INDEX orchestration_v2_projection_subagents_parent_node_idx ON orchestration_v2_projection_subagents(parent_node_id);
CREATE INDEX orchestration_v2_projection_subagents_provider_thread_idx ON orchestration_v2_projection_subagents(provider_thread_id);
CREATE INDEX orchestration_v2_projection_subagents_settled_idx
    ON orchestration_v2_projection_subagents(thread_id, status, completion_delivery_state, run_id)
  ;
CREATE INDEX orchestration_v2_projection_subagents_thread_idx ON orchestration_v2_projection_subagents(thread_id, started_at, subagent_id);
CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
  ;
CREATE INDEX orchestration_v2_projection_threads_project_updated_idx ON orchestration_v2_projection_threads(project_id, updated_at);
CREATE INDEX orchestration_v2_projection_threads_root_thread_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END
    )
  ;
CREATE INDEX orchestration_v2_projection_threads_subagent_result_idx
    ON orchestration_v2_projection_threads(
      thread_id, json_extract(payload_json, '$.lineage.parentThreadId')
    )
    WHERE CASE WHEN json_valid(payload_json) THEN
      json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
      AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
      ELSE 0 END
  ;
CREATE INDEX orchestration_v2_projection_threads_worktree_path_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
    )
  ;
CREATE INDEX orchestration_v2_projection_turn_items_active_ordinal_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
    WHERE status IN ('pending', 'running', 'waiting')
  ;
CREATE INDEX orchestration_v2_projection_turn_items_active_run_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE status IN ('pending', 'running', 'waiting')
  ;
CREATE INDEX orchestration_v2_projection_turn_items_conversation_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, type, run_id)
    WHERE type NOT IN (
      'command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool'
    )
  ;
CREATE INDEX orchestration_v2_projection_turn_items_failed_error_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, run_id, node_id, updated_at DESC, ordinal DESC, turn_item_id DESC
    )
    WHERE type = 'error' AND status = 'failed'
  ;
CREATE INDEX orchestration_v2_projection_turn_items_message_ordinal_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, json_extract(payload_json, '$.messageId'), ordinal
    )
    WHERE type IN ('user_message', 'assistant_message') AND json_valid(payload_json)
  ;
CREATE INDEX orchestration_v2_projection_turn_items_node_ordinal_idx ON orchestration_v2_projection_turn_items(node_id, ordinal);
CREATE INDEX orchestration_v2_projection_turn_items_provider_turn_idx ON orchestration_v2_projection_turn_items(provider_turn_id);
CREATE INDEX orchestration_v2_projection_turn_items_queued_input_idx
    ON orchestration_v2_projection_turn_items(run_id)
    WHERE type = 'user_message'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.inputIntent') = 'queued_turn'
  ;
CREATE INDEX orchestration_v2_projection_turn_items_recovery_idx
    ON orchestration_v2_projection_turn_items(thread_id)
    WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status IN ('pending', 'running', 'waiting')
  ;
CREATE INDEX orchestration_v2_projection_turn_items_run_ordinal_idx ON orchestration_v2_projection_turn_items(run_id, ordinal);
CREATE INDEX orchestration_v2_projection_turn_items_shell_pending_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
  ;
CREATE INDEX orchestration_v2_projection_turn_items_stop_request_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE type = 'run_interrupt_request'
  ;
CREATE INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id);
CREATE INDEX orchestration_v2_projection_turn_items_thread_run_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
  ;
CREATE INDEX orchestration_v2_projection_turn_items_thread_type_idx
    ON orchestration_v2_projection_turn_items(thread_id, type, status)
  ;
CREATE INDEX orchestration_v2_projection_turn_items_user_message_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
    WHERE type = 'user_message'
  ;
CREATE INDEX orchestration_v2_projection_turn_items_waiting_link_idx
    ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
    WHERE type = 'link_request' AND status = 'waiting'
  ;
CREATE INDEX orchestration_v2_provider_turns_codex_native_id_idx
    ON orchestration_v2_projection_provider_turns (
      json_extract(payload_json, '$.nativeTurnRef.nativeId')
    )
    WHERE json_extract(payload_json, '$.nativeTurnRef.driver') = 'codex'
  ;
CREATE INDEX t3_workflow_v2_assistant_admission_owner_idx ON t3_workflow_v2_assistant_admissions(assistant_id,created_at DESC,run_id DESC,thread_id);
CREATE INDEX t3_workflow_v2_assistant_routine_fire_owner_idx ON t3_workflow_v2_assistant_routine_fires(environment_id,assistant_id,fire_key);
CREATE INDEX t3_workflow_v2_assistant_routine_owner_idx ON t3_workflow_v2_assistant_routines(environment_id,assistant_id,task_id);
CREATE INDEX t3_workflow_v2_assistant_routine_recovery_idx ON t3_workflow_v2_assistant_routine_fires(task_id,started_at DESC,fire_key DESC);
CREATE INDEX t3_workflow_v2_assistant_run_attention_idx ON orchestration_v2_projection_runs(status,thread_id,run_id);
CREATE INDEX t3_workflow_v2_assistant_run_command_idx ON orchestration_events(stream_id,json_extract(metadata_json,'$.runId'),sequence) WHERE aggregate_kind='thread' AND command_id IS NOT NULL;
CREATE INDEX t3_workflow_v2_delivery_operations_recovery ON t3_workflow_v2_delivery_operations(stage,operation_id);
CREATE INDEX t3_workflow_v2_delivery_previews_task ON t3_workflow_v2_delivery_previews(project_id,task_id,command_id);
CREATE INDEX t3_workflow_v2_history_attachment_idx ON t3_workflow_v2_history_archive_attachments(attachment_id);
CREATE INDEX t3_workflow_v2_history_source_ref_idx ON t3_workflow_v2_history_archive_refs(source_ref);
CREATE INDEX t3_workflow_v2_history_thread_idx ON t3_workflow_v2_history_archives(thread_id,created_at,archive_id);
CREATE INDEX t3_workflow_v2_idx_instruction_deliveries_session ON t3_workflow_v2_instruction_deliveries(provider_session_id, run_ordinal);
CREATE INDEX t3_workflow_v2_idx_run_admissions_root ON t3_workflow_v2_run_admissions(root_id, phase);
CREATE INDEX t3_workflow_v2_idx_run_admissions_thread ON t3_workflow_v2_run_admissions(thread_id);
CREATE INDEX t3_workflow_v2_idx_team_binding_thread ON t3_workflow_v2_team_records(json_extract(payload_json,'$.threadId')) WHERE kind = 'run-binding';
CREATE INDEX t3_workflow_v2_idx_team_records_project_kind ON t3_workflow_v2_team_records(project_id, kind, record_id);
CREATE INDEX t3_workflow_v2_idx_work_activity_project_occurred
    ON t3_workflow_v2_work_activity(project_id, occurred_at, activity_id);
CREATE UNIQUE INDEX t3_workflow_v2_idx_work_attempts_one_active_task
    ON t3_workflow_v2_work_attempts(task_id)
    WHERE state IN ('leased', 'running');
CREATE INDEX t3_workflow_v2_idx_work_attempts_project_state
    ON t3_workflow_v2_work_attempts(project_id, state, leased_until, attempt_id);
CREATE INDEX t3_workflow_v2_idx_work_attempts_project_task_updated
    ON t3_workflow_v2_work_attempts(project_id, task_id, updated_at);
CREATE INDEX t3_workflow_v2_idx_work_blockers_project_attention
    ON t3_workflow_v2_work_blockers(project_id, attention, task_id);
CREATE INDEX t3_workflow_v2_idx_work_checkpoints_project_attempt
    ON t3_workflow_v2_work_checkpoints(project_id, attempt_id, captured_at, checkpoint_id);
CREATE INDEX t3_workflow_v2_idx_work_comments_project_created
    ON t3_workflow_v2_work_comments(project_id, created_at, comment_id);
CREATE INDEX t3_workflow_v2_idx_work_criteria_project_task
    ON t3_workflow_v2_work_criteria(project_id, task_id, criterion_id);
CREATE INDEX t3_workflow_v2_idx_work_decisions_project_updated
    ON t3_workflow_v2_work_decisions(project_id, updated_at, decision_id);
CREATE INDEX t3_workflow_v2_idx_work_events_project_command_sequence
    ON t3_workflow_v2_work_events(project_id, command_id, sequence);
CREATE INDEX t3_workflow_v2_idx_work_events_project_sequence
    ON t3_workflow_v2_work_events(project_id, sequence);
CREATE INDEX t3_workflow_v2_idx_work_events_project_type_sequence
    ON t3_workflow_v2_work_events(project_id, event_type, sequence);
CREATE INDEX t3_workflow_v2_idx_work_evidence_project_recorded
    ON t3_workflow_v2_work_evidence(project_id, recorded_at, evidence_id);
CREATE INDEX t3_workflow_v2_idx_work_knowledge_project_updated
    ON t3_workflow_v2_work_knowledge(project_id, updated_at, knowledge_id);
CREATE INDEX t3_workflow_v2_idx_work_projection_state_sequence
    ON t3_workflow_v2_work_projection_state(last_applied_sequence);
CREATE INDEX t3_workflow_v2_idx_work_relationships_project_from
    ON t3_workflow_v2_work_relationships(project_id, from_task_id, kind, to_task_id);
CREATE INDEX t3_workflow_v2_idx_work_relationships_project_to
    ON t3_workflow_v2_work_relationships(project_id, to_task_id, kind, from_task_id);
CREATE INDEX t3_workflow_v2_idx_work_tasks_project_state_updated
    ON t3_workflow_v2_work_tasks(project_id, state, updated_at, task_id);
CREATE INDEX t3_workflow_v2_idx_work_tasks_project_updated
    ON t3_workflow_v2_work_tasks(project_id, updated_at, task_id);
CREATE UNIQUE INDEX t3_workflow_v2_mcp_catalog_active_thread ON t3_workflow_v2_mcp_catalog_sessions(thread_id) WHERE json_extract(snapshot_json,'$.disposedAt') IS NULL;
CREATE INDEX t3_workflow_v2_mcp_catalog_pending ON t3_workflow_v2_mcp_catalog_sessions(pending_apply,catalog_session_id);
CREATE INDEX t3_workflow_v2_mcp_catalog_thread ON t3_workflow_v2_mcp_catalog_sessions(thread_id);
CREATE INDEX t3_workflow_v2_memory_current ON t3_workflow_v2_memory_sources(environment_id,owner_kind,owner_id,status,source_id);
CREATE INDEX t3_workflow_v2_memory_processing_pending ON t3_workflow_v2_memory_processing(status,operation_key);
CREATE TRIGGER orchestration_v2_turn_item_counts_delete
    AFTER DELETE ON orchestration_v2_projection_turn_items
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_counts SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '');
      DELETE FROM orchestration_v2_projection_turn_item_counts
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '') AND item_count <= 0;
    END;
CREATE TRIGGER orchestration_v2_turn_item_counts_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    BEGIN
      INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
      VALUES (new.thread_id, COALESCE(new.run_id, ''), 1)
      ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1;
    END;
CREATE TRIGGER orchestration_v2_turn_item_counts_update
    AFTER UPDATE OF thread_id, run_id ON orchestration_v2_projection_turn_items
    WHEN old.thread_id IS NOT new.thread_id OR old.run_id IS NOT new.run_id
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_counts SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '');
      DELETE FROM orchestration_v2_projection_turn_item_counts
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '') AND item_count <= 0;
      INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
      VALUES (new.thread_id, COALESCE(new.run_id, ''), 1)
      ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1;
    END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_fact_suppression AFTER INSERT ON t3_workflow_v2_memory_fact_tombstones WHEN NEW.owner_kind='assistant' BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) VALUES(NEW.environment_id,NEW.owner_id,1) ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) SELECT DISTINCT g.environment_id,g.recipient_id,1 FROM t3_workflow_v2_memory_grants g WHERE g.environment_id=NEW.environment_id AND g.owner_kind=NEW.owner_kind AND g.owner_id=NEW.owner_id AND g.recipient_kind='assistant' AND g.revoked_at IS NULL ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_memory_grants_owner_id_insert AFTER INSERT ON t3_workflow_v2_memory_grants WHEN NEW.owner_kind='assistant' BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) VALUES(NEW.environment_id,NEW.owner_id,1) ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_memory_grants_owner_id_update AFTER UPDATE ON t3_workflow_v2_memory_grants WHEN NEW.owner_kind='assistant' BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) VALUES(NEW.environment_id,NEW.owner_id,1) ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_memory_grants_recipient_id_insert AFTER INSERT ON t3_workflow_v2_memory_grants WHEN NEW.recipient_kind='assistant' BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) VALUES(NEW.environment_id,NEW.recipient_id,1) ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_memory_grants_recipient_id_update AFTER UPDATE ON t3_workflow_v2_memory_grants WHEN NEW.recipient_kind='assistant' BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) VALUES(NEW.environment_id,NEW.recipient_id,1) ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_memory_observations_owner_id_insert AFTER INSERT ON t3_workflow_v2_memory_observations WHEN NEW.owner_kind='assistant' BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) VALUES(NEW.environment_id,NEW.owner_id,1) ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_memory_observations_owner_id_update AFTER UPDATE ON t3_workflow_v2_memory_observations WHEN NEW.owner_kind='assistant' BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) VALUES(NEW.environment_id,NEW.owner_id,1) ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_memory_sources_owner_id_insert AFTER INSERT ON t3_workflow_v2_memory_sources WHEN NEW.owner_kind='assistant' BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) VALUES(NEW.environment_id,NEW.owner_id,1) ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_memory_sources_owner_id_update AFTER UPDATE ON t3_workflow_v2_memory_sources WHEN NEW.owner_kind='assistant' BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) VALUES(NEW.environment_id,NEW.owner_id,1) ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_shared_memory_observations_insert AFTER INSERT ON t3_workflow_v2_memory_observations BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) SELECT DISTINCT g.environment_id,g.recipient_id,1 FROM t3_workflow_v2_memory_grants g WHERE g.environment_id=NEW.environment_id AND g.owner_kind=NEW.owner_kind AND g.owner_id=NEW.owner_id AND g.source_id=NEW.source_id AND g.source_revision=NEW.source_revision AND g.recipient_kind='assistant' AND g.revoked_at IS NULL ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_shared_memory_observations_update AFTER UPDATE ON t3_workflow_v2_memory_observations BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) SELECT DISTINCT g.environment_id,g.recipient_id,1 FROM t3_workflow_v2_memory_grants g WHERE g.environment_id=NEW.environment_id AND g.owner_kind=NEW.owner_kind AND g.owner_id=NEW.owner_id AND g.source_id=NEW.source_id AND g.source_revision=NEW.source_revision AND g.recipient_kind='assistant' AND g.revoked_at IS NULL ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_shared_memory_sources_insert AFTER INSERT ON t3_workflow_v2_memory_sources BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) SELECT DISTINCT g.environment_id,g.recipient_id,1 FROM t3_workflow_v2_memory_grants g WHERE g.environment_id=NEW.environment_id AND g.owner_kind=NEW.owner_kind AND g.owner_id=NEW.owner_id AND g.source_id=NEW.source_id AND g.source_revision=NEW.source_revision AND g.recipient_kind='assistant' AND g.revoked_at IS NULL ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_assistant_epoch_shared_memory_sources_update AFTER UPDATE ON t3_workflow_v2_memory_sources BEGIN INSERT INTO t3_workflow_v2_assistant_memory_epochs(environment_id,assistant_id,epoch) SELECT DISTINCT g.environment_id,g.recipient_id,1 FROM t3_workflow_v2_memory_grants g WHERE g.environment_id=NEW.environment_id AND g.owner_kind=NEW.owner_kind AND g.owner_id=NEW.owner_id AND g.source_id=NEW.source_id AND g.source_revision=NEW.source_revision AND g.recipient_kind='assistant' AND g.revoked_at IS NULL ON CONFLICT(environment_id,assistant_id) DO UPDATE SET epoch=epoch+1; END;
CREATE TRIGGER t3_workflow_v2_history_immutable_rows BEFORE UPDATE ON t3_workflow_v2_history_archive_rows BEGIN SELECT RAISE(ABORT,'History payloads are immutable'); END;
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (1,'2026-11-30T12:00:00.000Z','OrchestrationEvents');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (10,'2026-11-30T12:00:00.000Z','ProjectionThreadsRuntimeMode');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (11,'2026-11-30T12:00:00.000Z','OrchestrationThreadCreatedRuntimeMode');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (12,'2026-11-30T12:00:00.000Z','ProjectionThreadsInteractionMode');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (13,'2026-11-30T12:00:00.000Z','ProjectionThreadProposedPlans');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (14,'2026-11-30T12:00:00.000Z','ProjectionThreadProposedPlanImplementation');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (15,'2026-11-30T12:00:00.000Z','ProjectionTurnsSourceProposedPlan');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (16,'2026-11-30T12:00:00.000Z','CanonicalizeModelSelections');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (17,'2026-11-30T12:00:00.000Z','ProjectionThreadsArchivedAt');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (18,'2026-11-30T12:00:00.000Z','ProjectionThreadsArchivedAtIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (19,'2026-11-30T12:00:00.000Z','ProjectionSnapshotLookupIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (2,'2026-11-30T12:00:00.000Z','OrchestrationCommandReceipts');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (20,'2026-11-30T12:00:00.000Z','AuthAccessManagement');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (21,'2026-11-30T12:00:00.000Z','AuthSessionClientMetadata');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (22,'2026-11-30T12:00:00.000Z','AuthSessionLastConnectedAt');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (23,'2026-11-30T12:00:00.000Z','ProjectionThreadShellSummary');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (24,'2026-11-30T12:00:00.000Z','BackfillProjectionThreadShellSummary');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (25,'2026-11-30T12:00:00.000Z','CleanupInvalidProjectionPendingApprovals');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (26,'2026-11-30T12:00:00.000Z','CanonicalizeModelSelectionOptions');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (27,'2026-11-30T12:00:00.000Z','ProviderSessionRuntimeInstanceId');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (28,'2026-11-30T12:00:00.000Z','ProjectionThreadSessionInstanceId');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (29,'2026-11-30T12:00:00.000Z','ProjectionThreadDetailOrderingIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (3,'2026-11-30T12:00:00.000Z','CheckpointDiffBlobs');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (30,'2026-11-30T12:00:00.000Z','ProjectionThreadShellArchiveIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (31,'2026-11-30T12:00:00.000Z','AuthAuthorizationScopes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (32,'2026-11-30T12:00:00.000Z','AuthPairingProofKeyThumbprint');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (33,'2026-11-30T12:00:00.000Z','ProjectionThreadsSettled');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (34,'2026-11-30T12:00:00.000Z','ProjectionThreadsSnoozed');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (35,'2026-11-30T12:00:00.000Z','ProjectionThreadTitleRegeneration');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (36,'2026-11-30T12:00:00.000Z','ProjectionThreadsPinned');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (37,'2026-11-30T12:00:00.000Z','ProjectionTurnsKeysetIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (38,'2026-11-30T12:00:00.000Z','ProjectionThreadsPinOrderKey');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (39,'2026-11-30T12:00:00.000Z','ProjectionProjectsDefaultThreadEnvMode');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (4,'2026-11-30T12:00:00.000Z','ProviderSessionRuntime');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (40,'2026-11-30T12:00:00.000Z','ProjectionProjectFaviconPath');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (41,'2026-11-30T12:00:00.000Z','AuthSessionClientConnection');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (42,'2026-11-30T12:00:00.000Z','ProjectionThreadLinkedPullRequest');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (43,'2026-11-30T12:00:00.000Z','ProjectionThreadsUnsettledAt');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (44,'2026-11-30T12:00:00.000Z','ClearAutomaticProjectModelDefaults');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (45,'2026-11-30T12:00:00.000Z','ProjectionProjectsAutoPull');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (46,'2026-11-30T12:00:00.000Z','RepairAutomaticSettlementTimestamps');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (47,'2026-11-30T12:00:00.000Z','ProjectionProjectIcon');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (48,'2026-11-30T12:00:00.000Z','ProjectionThreadBranchPullRequest');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (49,'2026-11-30T12:00:00.000Z','ProjectionThreadsActiveOrderKey');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (5,'2026-11-30T12:00:00.000Z','Projections');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (50,'2026-11-30T12:00:00.000Z','ProjectionThreadPullRequests');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (51,'2026-11-30T12:00:00.000Z','ProjectionThreadMessageContext');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (52,'2026-11-30T12:00:00.000Z','ProjectionThreadTitleState');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (53,'2026-11-30T12:00:00.000Z','PullRequestFilesViewed');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (54,'2026-11-30T12:00:00.000Z','ProjectionThreadsAutoSettleDisabledAt');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (55,'2026-11-30T12:00:00.000Z','OrchestrationV2');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (56,'2026-11-30T12:00:00.000Z','RemoveRedundantProjectionIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (57,'2026-11-30T12:00:00.000Z','ScheduledTaskWebhooks');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (58,'2026-11-30T12:00:00.000Z','WebhookRelayDeliveries');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (59,'2026-11-30T12:00:00.000Z','McpAppModelContext');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (6,'2026-11-30T12:00:00.000Z','ProjectionThreadSessionRuntimeModeColumns');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (60,'2026-11-30T12:00:00.000Z','ThreadSnapshotWindowIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (61,'2026-11-30T12:00:00.000Z','PullRequestReviewGuides');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (62,'2026-11-30T12:00:00.000Z','ThreadFailureLookupIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (63,'2026-11-30T12:00:00.000Z','DropUnusedV1Projections');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (64,'2026-11-30T12:00:00.000Z','CanonicalizeThreadPullRequestLinks');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (65,'2026-11-30T12:00:00.000Z','CodexUsageNativeTurnIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (66,'2026-11-30T12:00:00.000Z','RepairClientSettlementTimestamps');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (67,'2026-11-30T12:00:00.000Z','WebhookDedupe');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (68,'2026-11-30T12:00:00.000Z','ShellStopRequestIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (69,'2026-11-30T12:00:00.000Z','ThreadMessageSearch');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (7,'2026-11-30T12:00:00.000Z','ProjectionThreadMessageAttachments');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (70,'2026-11-30T12:00:00.000Z','PeerLinks');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (71,'2026-11-30T12:00:00.000Z','PeerLinkFence');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (72,'2026-11-30T12:00:00.000Z','WaitingLinkRequestIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (73,'2026-11-30T12:00:00.000Z','ActiveTurnItemIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (74,'2026-11-30T12:00:00.000Z','ExcludeAttachmentPlaceholdersFromSearch');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (75,'2026-11-30T12:00:00.000Z','SubagentDeliveryState');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (76,'2026-11-30T12:00:00.000Z','ProjectionProjectsPinArchive');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (77,'2026-11-30T12:00:00.000Z','RepairBooleanSettledOverride');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (78,'2026-11-30T12:00:00.000Z','DropOrchestrationEventCorrelationIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (79,'2026-11-30T12:00:00.000Z','DelegatedRecoveryIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (8,'2026-11-30T12:00:00.000Z','ProjectionThreadActivitySequence');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (80,'2026-11-30T12:00:00.000Z','ScheduledTaskThreadMode');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (81,'2026-11-30T12:00:00.000Z','ProjectionMessageSearchText');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (82,'2026-11-30T12:00:00.000Z','TurnItemConversationIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (83,'2026-11-30T12:00:00.000Z','CommandReadIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (84,'2026-11-30T12:00:00.000Z','LastExecutedRunIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (85,'2026-11-30T12:00:00.000Z','TurnItemCounts');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (86,'2026-11-30T12:00:00.000Z','QueuedTurnInputIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (87,'2026-11-30T12:00:00.000Z','ProjectionProjectsCustomTitle');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (88,'2026-11-30T12:00:00.000Z','TurnItemTypeStatusIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (89,'2026-11-30T12:00:00.000Z','ShellThreadReadIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (9,'2026-11-30T12:00:00.000Z','ProviderSessionRuntimeMode');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (90,'2026-11-30T12:00:00.000Z','AuthConnectDevices');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (91,'2026-11-30T12:00:00.000Z','AuthConnectDeniedRequests');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (92,'2026-11-30T12:00:00.000Z','QueuedTurnInputIndexJsonValid');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (93,'2026-11-30T12:00:00.000Z','ProviderTurnAttemptIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (94,'2026-11-30T12:00:00.000Z','TurnItemMessageOrdinalIndex');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (95,'2026-11-30T12:00:00.000Z','TurnItemInlineWorkOutput');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (96,'2026-11-30T12:00:00.000Z','RepairStaleTitleRegeneration');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (97,'2026-11-30T12:00:00.000Z','IssueTrackerBindings');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (98,'2026-11-30T12:00:00.000Z','ActiveShellIndexIndexes');
INSERT INTO "effect_sql_migrations" ("migration_id","created_at","name") VALUES (99,'2026-11-30T12:00:00.000Z','WebhookRelayReceipts');
INSERT INTO "orchestration_v2_projection_metadata" ("projection_name","schema_version","last_sequence","updated_at") VALUES ('thread-projections',1,0,'2026-11-30T12:00:00.000Z');
INSERT INTO "peer_environment_links" ("environment_id","secret_name","label","urls_json","access","linked_at","expires_at","last_reached_at","last_error","fenced") VALUES ('environment-peer-fixture','peer-link-00fixture','Fixture peer','["https://peer.example.invalid"]','auto','2026-11-30T12:00:00.000Z','2027-11-30T12:00:00.000Z',NULL,NULL,0);
INSERT INTO "scheduled_task_webhook_deliveries" ("delivery_id","task_id","received_at","method","query","headers_json","body","body_bytes","body_truncated","outcome","signature_verified","missing_fields_json","rendered_prompt","error") VALUES ('delivery:relay:hosted-legacy-1','scheduled-task:hosted-hook','2026-11-30T12:00:00.000Z','POST','','{}','{}',2,0,'filtered',0,'[]',NULL,NULL);
INSERT INTO "scheduled_task_webhook_relay_deliveries" ("relay_delivery_id","task_id","seen_at") VALUES ('hosted-legacy-1','scheduled-task:hosted-hook','2026-11-30T12:00:00.000Z');
INSERT INTO "scheduled_task_webhook_relay_receipts" ("relay_issuer","relay_delivery_id","hook_id","expires_at","result_json","work_delivery_id") VALUES ('hosted:https://relay.connect.invalid','hosted-receipt-1','scheduled-task:hosted-hook',4102444800000,'{"_tag":"not_found"}',NULL);
INSERT INTO "scheduled_tasks" ("task_id","title","prompt","enabled","schedule_json","project_id","thread_id","workspace_strategy_json","model_selection_json","runtime_mode","interaction_mode","created_by","creation_source","created_at","updated_at","next_run_at","last_run_at","last_run_status","last_run_error","run_count","webhook_token","webhook_secret","last_run_webhook_delivery_id","thread_mode") VALUES ('scheduled-task:hosted-hook','scheduled-task:hosted-hook','Review {{body.pull_request.url}}',1,'{"type":"webhook","signature":null}','project-fixture',NULL,'{"type":"root"}','{"instanceId":"codex","model":"gpt-5.4"}','full-access','default','user','web','2026-11-30T12:00:00.000Z','2026-11-30T12:00:00.000Z',NULL,NULL,'never',NULL,0,'hosted-token-0001',NULL,NULL,'new_thread');
INSERT INTO "scheduled_tasks" ("task_id","title","prompt","enabled","schedule_json","project_id","thread_id","workspace_strategy_json","model_selection_json","runtime_mode","interaction_mode","created_by","creation_source","created_at","updated_at","next_run_at","last_run_at","last_run_status","last_run_error","run_count","webhook_token","webhook_secret","last_run_webhook_delivery_id","thread_mode") VALUES ('scheduled-task:nightly','scheduled-task:nightly','Review {{body.pull_request.url}}',1,'{"type":"interval","everyMs":3600000}','project-fixture',NULL,'{"type":"root"}','{"instanceId":"codex","model":"gpt-5.4"}','full-access','default','user','web','2026-11-30T12:00:00.000Z','2026-11-30T12:00:00.000Z',NULL,NULL,'never',NULL,0,NULL,NULL,NULL,'new_thread');
INSERT INTO "scheduled_tasks" ("task_id","title","prompt","enabled","schedule_json","project_id","thread_id","workspace_strategy_json","model_selection_json","runtime_mode","interaction_mode","created_by","creation_source","created_at","updated_at","next_run_at","last_run_at","last_run_status","last_run_error","run_count","webhook_token","webhook_secret","last_run_webhook_delivery_id","thread_mode") VALUES ('scheduled-task:relay-hook','scheduled-task:relay-hook','Review {{body.pull_request.url}}',1,'{"type":"webhook","signature":null,"relayEnabled":true}','project-fixture',NULL,'{"type":"root"}','{"instanceId":"codex","model":"gpt-5.4"}','full-access','default','user','web','2026-11-30T12:00:00.000Z','2026-11-30T12:00:00.000Z',NULL,NULL,'never',NULL,0,'relay-token-0002',NULL,NULL,'new_thread');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (1,'Foundation','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (10,'ProjectTeamDispatch','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (11,'ProjectWorkDelivery','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (12,'ProjectMemory','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (13,'ProjectMemoryProcessing','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (14,'Assistants','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (15,'ProjectWorkDeliveryRecovery','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (16,'AssistantMemory','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (17,'ThreadHistoryArchive','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (18,'ExternalNotifications','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (19,'AssistantRoutines','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (2,'ProjectWork','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (20,'McpCatalogAliases','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (21,'ExternalNotificationOccurrences','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (3,'ProjectTeams','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (4,'ProjectIssueIntake','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (5,'ProjectWorkRunAdmission','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (6,'ProviderInstruction','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (7,'McpCatalog','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (8,'ProjectTerminal','2026-11-30T12:00:00.000Z');
INSERT INTO "t3_workflow_v2_migrations" ("migration_id","name","created_at") VALUES (9,'ManagedSkills','2026-11-30T12:00:00.000Z');
COMMIT;
