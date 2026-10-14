# Requirements Document

## Introduction

This document captures the requirements for the **Unified Multi-Agent AI Career Platform (Core MVP)** — a unified enterprise career platform designed for the HasoubLabs community to bridge the gap between vetted candidates and high-impact technology jobs through a multi-agent orchestration architecture. The platform operates as an invite-only, vetted ecosystem.

### Goals

- Provide a gated, verified onboarding funnel combining intake, automated scheduling, and token-based activation.
- Unify CV parsing, explainable job matching, and career coaching into one single interface.
- Support candidate lifecycle states (actively seeking vs. placed) and enable alumni peer contributions.
- Orchestrate specialized AI agents seamlessly in the background without exposing cognitive overhead to users.

### Non-Goals (MVP)

- Open public user registration or unvetted account creation.
- Direct automated job applications without candidate consent.
- Replacement of human interviewers, recruiters, or live career mentors.
- Building a generic social networking platform (e.g., complete LinkedIn replacement).

---

## Glossary

| Term | Definition |
|------|------------|
| **Applicant** | A HasoubLabs community member who has submitted an intake form but has not yet been approved or activated. |
| **Candidate** | An approved applicant who has completed token activation and holds an active platform account. |
| **Employed Alumni** | A candidate who has transitioned to `employed_placed` status; holds an Alumni badge and may opt into the peer network. |
| **Supervisor Agent** | The entry-point agent that classifies user intent and routes requests to specialized agents. |
| **CV Analysis Agent** | Specialized agent responsible for parsing and structuring CV data from PDF/DOCX files. |
| **Job Matching Agent** | Specialized agent that ranks job vacancies against a candidate profile using hybrid retrieval. |
| **Career Coach Agent** | Specialized agent that generates gap-analysis and CV improvement recommendations. |
| **AgentState** | The shared state object passed between all agents in the LangGraph pipeline. |
| **Magic Token / Invite Token** | A cryptographic single-use token (HMAC-SHA256, 72-hour TTL) dispatched to an approved applicant to gate account activation. |
| **Auto-Approval** | An admin-configurable rule that automatically approves applicants meeting predefined eligibility thresholds. |
| **Degraded State** | Partial-response mode activated when a specialized agent times out or fails; `state.degraded = true`. |
| **Hybrid Retrieval** | Combining vector similarity search (pgvector) with skill-intersection scoring to rank job matches. |
| **EARS** | Easy Approach to Requirements Syntax — structured format for verifiable requirements (`WHEN … THE SYSTEM SHALL …`). |
| **PII** | Personally Identifiable Information — data that must be sanitized before forwarding to external LLM APIs. |
| **NFR** | Non-Functional Requirement — a quality attribute constraint (latency, security, auditability, localization). |

---

## Requirements

### User Personas

| Persona | Who They Are | Core Need |
|---------|-------------|-----------|
| **Applicant / Candidate** | HasoubLabs community member seeking tech roles | Submits intake details, attends screening, and accesses the platform via secure invite token |
| **HasoubLabs Admin / Screening Lead** | Manages applicant intake, calendar availability, CV briefs, auto-approval thresholds, and token issuance | Efficient high-volume applicant processing with oversight controls |
| **Employed Alumni / Peer Mentor** | Former candidate successfully placed in industry | Holds an alumni badge; can opt in to provide referral links and peer guidance |
| **Partner Employer / Recruiter** | Searches vetted talent and views explainable candidate match summaries | Fast, explainable shortlisting of qualified applicants |

---

### User Stories

- **US-1 (Intake & Screening Reservation):** As an applicant, I want to submit my basic profile and CV through an intake portal and select an available interview slot from the admin's calendar so that my screening interview is scheduled without manual back-and-forth emails.

- **US-2 (Gated Single-Use Activation):** As an approved candidate, I want to receive a secure, single-use activation link so that I can set my password and access my pre-populated profile securely.

- **US-3 (CV Parsing & Profile Ingestion):** As a candidate, I want my submitted CV to automatically populate my profile entities (skills, experience, education) so that I do not have to re-enter data manually.

- **US-4 (Explainable Matching):** As a candidate, I want to see job opportunities with match explanations so that I understand why a role fits me and what gaps exist.

- **US-5 (Candidate Lifecycle & Placement Transition):** As a candidate who secured a job, I want to update my status to placed so that active job recommendations pause and my profile displays an Alumni badge.

- **US-6 (Admin Oversight & Policy Control):** As an admin, I want to toggle an auto-approval rule and review AI screening summaries so that I can process high volumes of applicants efficiently.

---

### Functional Requirements (EARS Syntax)

#### REQ-1: Intake & Calendar Scheduling

- **WHEN** an applicant completes the intake form with personal details and attaches a valid CV (`.pdf` or `.docx`, <= 10MB), **THE SYSTEM SHALL** persist the application record in `pending_review` status.

- **WHEN** an intake submission is successfully created, **THE SYSTEM SHALL** fetch available slots from the admin's Google Calendar and allow the applicant to reserve an open interview slot.

- **WHEN** a slot is reserved, **THE SYSTEM SHALL** dispatch calendar invites with a meeting link to both the applicant and the admin.

**Acceptance Criteria:**

```gherkin
Feature: Intake form submission and slot reservation

  Scenario: Successful intake submission with valid CV
    Given an applicant has filled in all required intake fields
    And the applicant has attached a PDF or DOCX file of 5 MB
    When the applicant submits the intake form
    Then the system persists an intake_applications record with status "pending_review"
    And the system returns HTTP 201 with application_id and a list of available_slots

  Scenario: Intake submission with oversized CV
    Given an applicant has filled in all required intake fields
    And the applicant has attached a file of 11 MB
    When the applicant submits the intake form
    Then the system rejects the submission with HTTP 422
    And returns a descriptive error indicating the file size limit

  Scenario: Slot reservation dispatches calendar invites
    Given an applicant has a pending intake application
    And the system has returned available interview slots
    When the applicant selects and confirms an available slot
    Then the system creates a Google Calendar event with a Meet link
    And updates the intake_applications record with calendar_event_id
    And returns HTTP 200 with event_id and invite_sent: true
```

#### REQ-2: Screening Review & Gated Onboarding

- **WHEN** the Auto-Approval toggle is enabled AND an applicant meets predefined eligibility thresholds (domain match, initial CV match score >= 75%), **THE SYSTEM SHALL** automatically approve the applicant without manual intervention.

- **WHEN** the Auto-Approval toggle is disabled, **THE SYSTEM SHALL** hold the applicant in `pending_review` until an admin manually triggers an approval or rejection decision.

- **WHEN** an applicant is approved, **THE SYSTEM SHALL** generate a cryptographic single-use invite token (valid for 72 hours) and dispatch an activation link to the applicant's registered email.

- **WHEN** an unauthenticated user attempts to register without a valid, unexpired invite token, **THE SYSTEM SHALL** deny registration and return an unauthorized access error.

- **WHEN** an approved candidate completes token activation, **THE SYSTEM SHALL** initialize their account, mark the token as consumed, and pre-populate their profile with data extracted from their intake CV.

**Acceptance Criteria:**

```gherkin
Feature: Screening review and gated onboarding

  Scenario: Auto-approval triggers when threshold is met
    Given the auto_approval_enabled flag is set to true
    And an applicant has a prelim_score of 0.80
    When the BullMQ prelim_score job completes
    Then the intake_applications record status is updated to "approved"
    And auto_approved is set to true
    And an invite token is generated with a 72-hour expiry
    And an activation email is dispatched to the applicant

  Scenario: Manual review queue when auto-approval is disabled
    Given the auto_approval_enabled flag is set to false
    And an applicant has a prelim_score of 0.90
    When the BullMQ prelim_score job completes
    Then the intake_applications record remains in "pending_review" status
    And the admin dashboard receives a Socket.IO notification

  Scenario: Registration attempt without a valid invite token
    Given an unauthenticated user has no invite token
    When the user attempts to access the activation endpoint
    Then the system returns HTTP 401 Unauthorized

  Scenario: Token activation initialises candidate account
    Given an approved applicant has a valid, unexpired, unconsumed invite token
    When the applicant submits the raw token with a chosen password
    Then the system verifies the HMAC digest against invite_tokens.token_hash
    And creates a candidates record with status "actively_seeking"
    And sets invite_tokens.consumed_at to the current timestamp
    And returns HTTP 200 with an access_token (JWT) and candidate_id

  Scenario: Expired token is rejected
    Given an approved applicant has an invite token that expired 1 hour ago
    When the applicant submits the raw token
    Then the system returns HTTP 410 Gone

  Scenario: Already-consumed token is rejected
    Given an invite token that has already been consumed
    When the applicant submits the same raw token again
    Then the system returns HTTP 409 Conflict
```

#### REQ-3: CV Parsing & Entity Extraction

- **WHEN** a candidate CV is parsed, **THE SYSTEM (CV Analysis Agent) SHALL** extract skills, experience, and education, and tag entities in English and Hebrew within 5 seconds.

- **WHEN** the CV upload format is invalid or exceeds 10MB, **THE SYSTEM SHALL** reject the file and return a clear descriptive error message.

**Acceptance Criteria:**

```gherkin
Feature: CV parsing and entity extraction

  Scenario: Successful bilingual CV parse within SLA
    Given a candidate has an active account
    And has uploaded a valid PDF CV containing English and Hebrew text
    When the CV Analysis Agent processes the file
    Then the agent extracts skills, experience, and education entities
    And each entity carries a language tag of "en", "he", or "mixed"
    And the result is written to candidates.profile_entities
    And a vector embedding is stored in cv_embeddings
    And the entire node execution completes within 5 seconds

  Scenario: CV parse exceeds Unstructured.io timeout
    Given the Unstructured.io service takes longer than 4 seconds to respond
    When the CV Analysis Agent is invoked
    Then the agent aborts the Unstructured.io call
    And sets state.degraded to true
    And returns a partial response without CV analysis data
```

#### REQ-4: Multi-Agent Orchestration & Workflow

- **WHEN** a user triggers a career query or matching request, **THE SYSTEM (Supervisor Agent) SHALL** classify the intent and delegate sub-tasks to the corresponding specialized agent.

- **WHEN** any specialized agent fails or exceeds an 8-second execution window, **THE SYSTEM SHALL** log the failure, trigger a fallback, and return a partial response with a degraded-state indicator.

**Acceptance Criteria:**

```gherkin
Feature: Multi-agent orchestration

  Scenario: Supervisor routes a cv_analysis intent correctly
    Given a candidate submits a request with intent "cv_analysis"
    When the supervisor_node classifies the intent
    Then the request is routed exclusively to the cv_analysis_node
    And no other specialized agent is invoked

  Scenario: Specialized agent timeout triggers graceful degradation
    Given a specialized agent node takes longer than 8 seconds to execute
    When the asyncio timeout fires
    Then state.degraded is set to true
    And state.error_context contains the node name and "execution timeout"
    And the response_aggregator_node constructs a partial_response
    And the API layer returns HTTP 200 with degraded: true
    And a raw 500 error is never surfaced to the caller

  Scenario: PII sanitizer runs before every external LLM call
    Given a candidate's cv_raw_text is present in AgentState
    When any specialized agent prepares to forward state to LiteLLM
    Then pii_sanitizer_node executes first
    And cv_sanitized_text replaces all PII tokens before transmission
    And cv_raw_text is never forwarded to an external LLM API
```

#### REQ-5: Candidate-to-Job Matching & Explainability

- **WHEN** a candidate requests job recommendations, **THE SYSTEM (Job Matching Agent) SHALL** rank available vacancies using hybrid retrieval (vector similarity + skill intersection) and return the top matching results.

- **WHEN** match results are displayed, **THE SYSTEM SHALL** present an explainability breakdown detailing matched vs. missing skills.

**Acceptance Criteria:**

```gherkin
Feature: Hybrid job matching and explainability

  Scenario: Hybrid scoring returns ranked results with explainability
    Given a candidate has a cv_embedding stored in cv_embeddings
    When the Job Matching Agent is invoked
    Then the agent queries pgvector for the top 50 nearest job embeddings
    And computes the skill intersection score for each candidate
    And applies the formula: final_score = 0.6 * vector_score + 0.4 * skill_score
    And returns the top 10 results sorted by final_score descending
    And each result includes matched_skills and missing_skills arrays

  Scenario: Match records are persisted
    Given the Job Matching Agent has produced top-10 results
    When the results are written to the database
    Then 10 rows are inserted into job_match_records
    And each row contains vector_score, skill_score, final_score, and run_id
```

#### REQ-6: Candidate Lifecycle, Placement & Alumni Roles

- **WHEN** a candidate's employment status is updated to `employed_placed` (via self-report or admin update), **THE SYSTEM SHALL** record the placement date, suspend active job alert notifications, and display an "Hasoub Alumni" badge on the profile.

- **WHEN** an alumni candidate opts into the peer network, **THE SYSTEM SHALL** enable referral link sharing capabilities and list their profile in the community directory.

**Acceptance Criteria:**

```gherkin
Feature: Candidate lifecycle and alumni transition

  Scenario: Candidate marks themselves as placed
    Given a candidate has status "actively_seeking"
    When the candidate updates their employment status to "employed_placed"
    Then candidates.placement_date is set to the current timestamp
    And active job alert notifications are suspended for this candidate
    And the profile displays a "Hasoub Alumni" badge

  Scenario: Alumni opts into the peer network
    Given a candidate has status "employed_placed"
    When the alumni sets alumni_opt_in to true
    Then the system enables referral link sharing for their account
    And their profile appears in the community directory listing
```

---

### Non-Functional Requirements

| ID | Requirement |
|----|-------------|
| **NFR-1** | Multi-agent orchestration pipeline p95 latency must remain under 4.0 seconds for dashboard insights. |
| **NFR-2** | All PII and CV files must be encrypted at rest (AES-256) and in transit (TLS 1.3). Tokens must use secure cryptographic generation (e.g., HMAC-SHA256). |
| **NFR-3** | All agent actions, intake submissions, status transitions, and token redemptions must emit structured audit logs with trace IDs. |
| **NFR-4** | Support bidirectional text rendering (LTR/RTL) for English and Hebrew across the portal and parsing engines. |

---

### Assumptions & Open Questions

#### Assumptions

- Admin calendar availability is synchronized via Google Calendar API or a dedicated integration tool.
- Initial job inventory is maintained through internal HasoubLabs partner records.

#### Open Questions

- What is HasoubLabs' exact policy when a candidate gets hired? Should their account convert to an Alumni/Mentor tier, remain read-only, or transition into an active Referral provider?
- Does HasoubLabs require multi-interviewer assignment for the intake calendar, or is screening managed by a single lead?
