/**
 * The reasons an error may name. A service writes its own, and could put there
 * what it was sent, a token included: a name that is not one of these is left
 * out. From the pages docs/agents/connections.md lists.
 */
const OURS = "account_changed channel page thread";
const SLACK = `access_denied accesslimited account_inactive app_access_restricted cannot_reply_to_message channel_is_limited_access channel_not_found
  deprecated_endpoint ekm_access_denied enterprise_is_restricted fatal_error internal_error invalid_arguments invalid_cursor invalid_limit invalid_types
  is_archived message_limit_exceeded messages_tab_disabled method_deprecated method_not_supported_for_channel_type missing_argument missing_scope
  msg_blocks_too_long no_permission no_query no_text not_allowed_token_type not_in_channel org_login_required posting_to_channel_denied rate_limited
  ratelimited request_timeout restricted_action restricted_action_non_threadable_channel restricted_action_read_only_channel
  restricted_action_thread_locked restricted_action_thread_only_channel service_unavailable slack_connect_file_link_sharing_blocked
  team_access_not_granted team_added_to_org team_not_found thread_not_found two_factor_setup_required user_not_found user_not_visible`;
/** OneDrive's names, then Exchange's for mail and the calendar. */
const MICROSOFT = `accessDenied accessRestricted activityLimitReached generalException invalidParameterFormat invalidPath invalidQueryOption invalidRange
  invalidRequest invalidStartIndex itemNotFound malwareDetected maxQueryLengthExceeded notAllowed notSupported parameterIsTooLong pathIsTooLong
  quotaLimitReached resourceModified resyncRequired serviceNotAvailable throttledRequest tooManyResultsRequested tooManyTermsInQuery virusSuspicious
  ErrorAccessDenied ErrorCalendarDurationIsTooLong ErrorCalendarViewRangeTooBig ErrorInternalServerError ErrorInvalidIdMalformed ErrorInvalidOperation
  ErrorInvalidPropertySet ErrorInvalidRequest ErrorItemNotFound ErrorMailboxMoveInProgress ErrorMailboxStoreUnavailable ErrorNonExistentMailbox
  ErrorQuotaExceeded ErrorServerBusy`;
const KNOWN = new Set([OURS, SLACK, MICROSOFT].flatMap((names) => names.split(/\s+/)));

export const knownDetail = (name: unknown): string | null => (typeof name === "string" && KNOWN.has(name) ? name : null);
