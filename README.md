# SpecimenBudget

SpecimenBudget is an Atlassian Forge app for Jira Cloud that helps hardware test teams plan the use of scarce physical specimens. It assigns specimens to test groups and, when a specimen is quarantined, shows which protected reserve could restore the plan. Its workflow validator, which a Jira administrator adds by hand, blocks destructive-test work items until the specimen is eligible and its prerequisite evidence is complete.

Built by Hashir Abdullah for Atlassian Codegeist 2026.

> [!IMPORTANT]
> SpecimenBudget is a planning and workflow aid. It is not a certified safety interlock, and it does not control test equipment. The Destruction Check treats Jira labels, issue links and statuses as a proxy for test evidence. Keep your laboratory's own controls in place.

## Contents

**Overview**

- [The problem](#the-problem)
- [How SpecimenBudget solves it](#how-specimenbudget-solves-it)
- [Implemented features](#implemented-features)
- [Verified results](#verified-results)
- [Architecture](#architecture)
- [Technology stack and Forge modules](#technology-stack-and-forge-modules)

**Try it, in this order**

1. [Installation for judges](#installation-for-judges)
2. [Dashboard quick start with the demo dataset](#dashboard-quick-start-with-the-demo-dataset)
3. [Workflow configuration for a company-managed project](#workflow-configuration-for-a-company-managed-project)
4. [Destruction Check demonstration](#destruction-check-demonstration)
5. [Quarantine SP-001 and recover with protected reserve SP-004](#quarantine-sp-001-and-recover-with-protected-reserve-sp-004)
6. [Rovo agent](#rovo-agent)

**Reference**

- [Local development, build and testing](#local-development-build-and-testing)
- [Permissions, data storage and security](#permissions-data-storage-and-security)
- [Limitations](#limitations)
- [License and developer](#license-and-developer)

## The problem

Hardware qualification often depends on a few physical specimens, such as prototypes, engineering samples or units from a pilot build. Each specimen supports some tests and not others, and each test group needs a specimen of one exact hardware revision. Some tests destroy the specimen, so they run last, after the non-destructive steps that the same specimen must pass first.

Teams that test this way run into the same problems:

- **Allocation.** With few specimens, assigning them to test groups is a matching problem. A choice that suits one group can leave another group with no usable specimen.
- **Change.** When a specimen fails an inspection or is damaged, it is quarantined. The team then has to work out whether the remaining specimens still cover the plan and whether a specimen held back as a reserve must be released. The replacement repeats its test group from the start, because results from one physical unit do not carry over to another.
- **Premature destruction.** If a destructive test starts before its prerequisites are complete on that exact specimen, the specimen is consumed, the evidence it should have produced is lost, and requirements may have to be re-tested on new hardware.

This information often lives in spreadsheets outside Jira, so a Jira transition such as "start destructive test" cannot see the specimen's state.

## How SpecimenBudget solves it

SpecimenBudget keeps a specimen register for each Jira project and uses it in these parts of Jira:

- **Project dashboard.** A SpecimenBudget page in each project shows the specimens, test groups and saved allocation, an on-demand allocation preview and, when no complete allocation exists, the recovery options. Project administrators can save an allocation, quarantine a specimen or authorize a protected reserve. Quarantine and reserve authorization need a confirmation dialog.
- **Destruction Check.** A Jira workflow validator. It blocks a transition unless the specimen named on the work item is eligible for destructive testing in the project's live data and every blocking requirement visible to the transitioning user is complete, in the same project and labeled for the same specimen.
- **Rovo agent.** A read-only agent that explains a project's specimen status, saved allocation, allocation feasibility and recovery options in Rovo Chat.

Allocation, validation and recovery decisions come from deterministic JavaScript functions without I/O, so the same data always produces the same answer. The Rovo agent explains those results. It does not make the decisions.

### What each decision means

| Decision | What it means | What it does not mean |
| --- | --- | --- |
| Saved allocation | Which specimen may be used for which test group, for the data version it names. | Permission to start destructive testing. |
| Protected reserve authorization | The reserve may now be used in allocations. | Test evidence, or permission to start destructive testing. |
| Destruction Check passes | The specimen is eligible in the live data, and every blocking requirement visible to the transitioning user is complete, in the same project and labeled for that specimen. | Proof that the physical tests were performed or passed. |

The Destruction Check never reads the saved allocation. A reserve authorization only removes the "protected reserve not authorized" condition, and evidence for the same specimen is always required.

## Implemented features

### Specimen register

- One record per Jira project in Forge hosted storage, holding the specimens, test capabilities, test groups and test requirements.
- A specimen has an ID, a name, a revision, a list of capabilities and four flags: available, quarantined, protected reserve and reserve authorized.
- A test group requires one exact specimen revision and lists ordered steps. Each step names the capability it needs, whether it is destructive and, optionally, a prerequisite step.
- Dataset rules are checked on every read and every write (`src/domain/validation.js`). Examples: unique IDs, no unknown references, exactly one requirement per test group, steps numbered 1, 2, 3 without gaps, prerequisites earlier in the same group, each step's destructive flag matching its capability, the destructive step last, authorization only on protected reserves, and no specimen that is both available and quarantined.
- A stored record that breaks a rule is refused. It is never repaired or replaced with demo data.
- Every update is conditional on the stored data version. When two changes race, one applies and the other ends in a conflict without changing anything.
- The register is currently filled from the built-in demo dataset. There is no editor for your own specimens yet (see [Limitations](#limitations)).

### Deterministic allocation engine

`solveAllocation(dataset)` in `src/domain/assignmentEngine.js`:

- Assigns exactly one specimen to each test group. A specimen serves at most one group and runs all of that group's steps.
- Applies hard constraints that are never relaxed. The specimen must be available, not quarantined and of exactly the group's required revision. It must carry every capability the group's steps need, and it must not be a protected reserve unless that reserve is authorized.
- Runs an exhaustive depth-first search with backtracking over sorted inputs, so the order of the input data does not change the result. Datasets are limited to 8 specimens and 8 test groups, which bounds the search at 8! = 40,320 complete assignments.
- Prefers ordinary specimens. Among complete assignments it picks one with the fewest protected reserves, even when a reserve is authorized, and breaks remaining ties by the lexicographically smallest list of specimen IDs in test group order.
- Explains an infeasible result. Either a group has no eligible specimen (`no-eligible-specimen`), or a set of groups competes for too few specimens (`global-conflict`, reported as the smallest such set). Every ineligible specimen comes with coded reasons: `unavailable`, `quarantined`, `revisionMismatch`, `missingCapabilities` or `unauthorizedProtectedReserve`.
- Is a pure function: no I/O, clock or randomness, and no changes to its input. Bad input is reported as an `invalid-input` result instead of an exception.

### Independent allocation validator

`validateAllocation(dataset, plan)` in `src/domain/allocationValidator.js`:

- Derives every hard constraint again from the dataset and checks a proposed plan against it. It does not import or call the engine, and it declares its own size limits.
- Reads only `status`, `assignments` and `reserveUsedCount` from the plan. Anything else the plan says about itself is ignored.
- Checks that every group is assigned exactly once, that no unknown group or specimen appears and that no specimen is used twice. For each assignment it checks availability, quarantine, the exact revision, capabilities and reserve authorization, and that the revision the plan reports matches the stored specimen. It also recounts `reserveUsedCount`.
- Returns machine-readable error codes and never throws. It checks feasibility, not optimality.
- Runs on every allocation preview, again on the server before a save, on every read of a saved allocation from storage and on every recovery simulation.

### Specimen quarantine and recovery

`src/services/specimenRecovery.js`:

- A project administrator can quarantine a specimen from the specimen register after confirming a dialog. The specimen becomes quarantined and unavailable, any reserve authorization on it is withdrawn, and the saved allocation is cleared in the same write.
- No action lifts a quarantine.
- The recovery preview is read-only and open to everyone with the Browse Projects permission. When no complete allocation exists, it simulates authorizing each protected reserve that is available and not yet authorized, one reserve at a time, on the same stored data version. Every simulated plan must also pass the independent validator.
- Each recovery option names the reserve, the test group it would serve and the steps it must run, in order. Evidence never moves between specimens, so the replacement runs every step of its test group from scratch.
- The main outcomes are `approval-required` (at least one reserve would restore a complete allocation), `no-single-reserve-solution` and `already-feasible`.

### Protected reserve authorization

- A protected reserve is left out of every allocation until a project administrator authorizes it.
- Authorization starts from a recovery option and needs a confirmation dialog. The server also requires `confirmed: true` and the data version that the recovery preview was based on. If the project changed in the meantime, the request ends in a conflict and nothing changes.
- Only a protected reserve that is available and not quarantined can be authorized.
- Authorization saves no allocation and clears any saved one. The administrator previews and saves a new allocation afterwards.
- The engine and the validator only read the authorization flag. Nothing sets it automatically, and the Rovo agent cannot set it.

### Jira Destruction Check workflow validator

The **SpecimenBudget Destruction Check** (`src/destructionCheck.js`) runs on every transition it is attached to. It checks the following, in this order, and blocks the transition at the first failure:

1. The event names a work item, and the transition does not change labels or issue links. This uses the `modifiedFields` that Jira sends with the event, before any other call.
2. One read of the work item, as the transitioning user, for its labels, issue links and project.
3. The work item has exactly one label of the form `specimen-<ID>`, for example `specimen-SP-001`. The ID is used exactly as written, including its case.
4. One read of the SpecimenBudget data of the work item's project. The project is the one Jira reports for the work item, never one named anywhere else.
5. The specimen is in that project's register, available, not quarantined, not an unauthorized protected reserve, and has a destructive testing capability.
6. At least one requirement blocks the work item through a **Blocks** link, shown as **is blocked by** on the work item. Other link types are ignored. The check evaluates the blocking requirements that are visible to the transitioning user, because it reads the work item and each requirement with that user's Jira permissions. Each one must be in the same project, have a status in Jira's Done category, and carry exactly one specimen label, identical to the work item's.

It also:

- Fails closed. Missing data, an unusable Jira answer, a storage error or an unexpected fault blocks the transition, and the function never throws.
- Is read-only. It never writes to storage and never reads the allocation plan.
- Shows Jira users a reason that names only the specimen and the requirement keys they can already see.
- Logs failures caused by errors as one line with the stage, error name, code and HTTP status. Issue keys, labels, specimen IDs, account IDs and response bodies are never logged, and expected blocks are not logged at all.

### Read-only Rovo agent

- **SpecimenBudget Agent** (`rovo:agent`) has one action, **Get SpecimenBudget project status** (`get-specimenbudget-project-status`, `actionVerb: GET`).
- The action resolves the project through Jira as the calling user, requires Browse Projects and reads one stored snapshot. It runs the same Specimen Register and Specimen Recovery code on that snapshot, through a repository whose write methods always throw.
- It returns the project key and data version, every specimen with its flags and capabilities, the test groups with ordered steps and prerequisites, pending requirements, the saved allocation, a freshly computed and independently validated allocation preview, and the recovery options when no complete allocation exists.
- The agent's instructions require it to call the action for every question, state the project key and data version, keep the saved allocation and the preview apart, and never say that an allocation authorizes destructive testing.

## Verified results

- 368 automated tests passed across 40 suites (`npm test`).
- The app was deployed to the Forge production environment.
- A fresh installation on a separate Jira Cloud site succeeded.
- Dashboard initialization, allocation preview, saving an allocation and persistence of the saved allocation after a page refresh were verified.
- Seven production workflow validation scenarios passed on a separately configured company-managed project.

The automated tests use the Node.js built-in test runner. They need no Jira site, Forge login or network connection: storage is an in-memory fake (`src/storage/inMemoryStateStore.js`), and Jira responses are injected.

## Architecture

```mermaid
flowchart TB
    subgraph jira["Jira Cloud"]
        page["SpecimenBudget project page<br/>Custom UI dashboard"]
        transition["Workflow transition<br/>into In Progress or Done"]
        chat["Rovo Chat<br/>SpecimenBudget Agent"]
    end

    subgraph functions["Forge functions"]
        resolver["dashboard-resolver-fn<br/>permission gate and payload allowlist"]
        check["destruction-check-fn<br/>Destruction Check"]
        action["rovo-project-status-fn<br/>read-only status action"]
    end

    subgraph core["Shared domain and services"]
        services["Specimen Register<br/>Specimen Recovery"]
        engine["Allocation engine"]
        validator["Independent allocation validator"]
        repo["Project repository<br/>validates every record"]
    end

    rest["Jira REST API<br/>called as the user"]
    store[("Forge Custom Entity Store<br/>specimenbudget-state")]

    page -->|invoke| resolver
    transition -->|validator event| check
    chat -->|action call| action

    resolver --> services
    action -->|read-only snapshot| services
    services --> engine
    services --> validator
    services --> repo
    action -->|one read| repo
    check -->|one read| repo
    repo --> store

    resolver -->|permission check| rest
    action -->|project lookup and permission check| rest
    check -->|work item and requirements| rest
```

- **Entry points.** Each Jira surface calls its own Forge function. The project page calls the dashboard resolver through `invoke`, Jira calls the Destruction Check during a transition, and Rovo calls the status action.
- **Shared core.** The dashboard and the Rovo action use the same Specimen Register and Specimen Recovery services, which call the engine and the independent validator. The Destruction Check reads the repository directly and evaluates the specimen itself.
- **One storage entity.** `specimenbudget-state` holds one record per Jira project, and the repository validates every record it reads or writes.
- **Jira as the user.** Every Jira REST call uses `asUser()`, so Jira applies the caller's own permissions. No code path calls Jira with the app's own credentials.

Each entry point takes the project from a trusted source:

| Entry point | Where the project comes from |
| --- | --- |
| Dashboard | The Forge resolver context (`context.extension.project.id`). A browser payload that names a project is refused. |
| Destruction Check | Jira's answer for the work item (`fields.project.id`), read as the transitioning user. |
| Rovo action | A project key or ID from the chat is only a question. Jira resolves it as the user, and identifiers that name different projects are refused. |

## Technology stack and Forge modules

| Area | Choice |
| --- | --- |
| Platform | Atlassian Forge on Jira Cloud, with Rovo |
| Runtime | Node.js 24 (`nodejs24.x`), arm64, 256 MB |
| Language | JavaScript: CommonJS in the backend, ES modules in the dashboard |
| Dashboard | Forge Custom UI written with plain DOM APIs and CSS, bundled by esbuild |
| Storage | Forge Custom Entity Store through `@forge/kvs` |
| Runtime dependencies | `@forge/api` ^8.6.0, `@forge/kvs` ^2.1.4, `@forge/resolver` ^2.0.2 |
| Development dependencies | `@forge/bridge` ^7.5.1 (the dashboard imports only `invoke`), `esbuild` ^0.28.2 |
| Tests | Node.js built-in test runner (`node --test`) |

The app uses no UI framework, no external service and no AI model in its decision logic.

Forge modules declared in `manifest.yml`:

| Module type | Key | Purpose |
| --- | --- | --- |
| `jira:projectPage` | `specimenbudget-dashboard` | The SpecimenBudget page in each project. Custom UI resource `dashboard-ui` (`static/dashboard/build`) with the resolver `dashboard-resolver-fn`. |
| `jira:workflowValidator` | `specimen-destruction-check` | **SpecimenBudget Destruction Check**, run by `destruction-check-fn`. |
| `rovo:agent` | `specimenbudget-agent` | **SpecimenBudget Agent**, read-only, with three conversation starters. |
| `action` | `get-specimenbudget-project-status` | Read-only Rovo action (`actionVerb: GET`), run by `rovo-project-status-fn`. |
| `function` | `destruction-check-fn` | Handler `destructionCheck.validate`. |
| `function` | `dashboard-resolver-fn` | Handler `dashboard/resolver.handler`. |
| `function` | `rovo-project-status-fn` | Handler `rovo/projectStatusAction.handler`. |

The storage entity `specimenbudget-state` has the attributes `schemaVersion`, `version`, `projectId`, `dataset` and `allocationPlan`.

## Installation for judges

### What you need

- A Jira Cloud site where you are a site administrator. Installing a Forge app from an installation link requires site administrator rights. A test site is best, because the demonstration stores data and changes workflow configuration.
- For the workflow demonstration: Jira administrator rights (the Administer Jira global permission) to create a work type, a workflow and a workflow scheme, and a company-managed project in which you have the Administer Projects permission.
- For the Rovo agent: Rovo available on the site.

Current Jira Cloud calls projects **spaces** (so project settings appear as **Space settings**) and issue types **work types**. This guide says "project" to match the app's module names and the Jira API. The steps are the same.

### Steps

1. Open the SpecimenBudget installation link from the Codegeist submission. The link is not published in this repository.
2. Sign in with the Atlassian account that administers your test site.
3. Review the app details and the access it requests. SpecimenBudget requests only the `read:jira-work` and `storage:app` scopes (see [Permissions](#permissions)).
4. Choose your site and Jira, confirm the installation, and wait until Jira reports that it is complete.
5. Open a company-managed project and find **SpecimenBudget** among the project's pages. It can appear directly in the project's top navigation tabs or under **More**, as observed during the verified installation.

Installing SpecimenBudget changes no Jira configuration. A Jira administrator adds the workflow validator by hand, as described in [Workflow configuration](#workflow-configuration-for-a-company-managed-project).

Atlassian reference: [Distribute your apps](https://developer.atlassian.com/platform/forge/distribute-your-apps/).

## Dashboard quick start with the demo dataset

Use the company-managed project that you will also use for the workflow demonstration. The Destruction Check reads only the SpecimenBudget data of the work item's own project.

1. Open **SpecimenBudget** in the project. If Jira asks you to allow access, select **Allow access**. The app calls Jira as you to check your project permissions.
2. The page says **This project has no SpecimenBudget data yet**. Select **Load demo dataset**. Only project administrators see this button. The banner reads `Demo dataset loaded (data version 1).` Loading never overwrites existing data.
3. Check the **Summary**: 5 specimens, 5 available, 0 quarantined, 1 protected reserve with 0 authorized, 4 test groups, 4 of 4 requirements pending, and no saved allocation. The **Specimen register** shows SP-004 as `Protected reserve – not authorized`. **Test groups and requirements** shows GROUP-B with step B1 followed by the destructive step P5.
4. Select **Preview allocation**. The preview is read-only. It reports **A complete allocation is possible.**, the assignments in the table below, `Protected reserves used: 0` and the independent validator result **Passed**.
5. Select **Save allocation**. The banner reads `Allocation saved. The project data is now version 2.`, and the **Saved allocation** table appears with `Based on data version 1`.
6. Refresh the browser page. The saved allocation is still shown.

Expected first allocation:

| Test group | Specimen | Reason |
| --- | --- | --- |
| GROUP-A | SP-002 | Needs Visual inspection and Electrical testing. SP-002 and SP-005 qualify, and the tie-break on specimen IDs picks SP-002. |
| GROUP-B | SP-001 | Needs Destructive testing. SP-001 is the only eligible specimen, because the reserve SP-004 is not authorized. |
| GROUP-C | SP-003 | Needs Visual inspection. SP-003 is the eligible specimen left after the other groups are served. |
| GROUP-D | SP-005 | Needs Visual inspection and Electrical testing. |

The demo dataset is synthetic:

| Specimen | Revision | Capabilities | Starting state |
| --- | --- | --- | --- |
| SP-001 | 1 | Visual inspection, Destructive testing | Available |
| SP-002 | 1 | Visual inspection, Electrical testing | Available |
| SP-003 | 1 | Visual inspection | Available |
| SP-004 | 1 | Visual inspection, Destructive testing | Available, protected reserve, not authorized |
| SP-005 | 1 | Visual inspection, Electrical testing | Available |

| Test group | Required revision | Steps in order |
| --- | --- | --- |
| GROUP-A | 1 | A1 Visual inspection, A2 Electrical testing |
| GROUP-B | 1 | B1 Visual inspection, then P5 Destructive testing (destructive, prerequisite B1) |
| GROUP-C | 1 | C1 Visual inspection |
| GROUP-D | 1 | D1 Visual inspection, D2 Electrical testing |

Each test group has one requirement (REQ-1 to REQ-4), all pending. These requirements are records in the SpecimenBudget dataset, not Jira work items.

Users with Browse Projects but not Administer Projects see the page as **Viewer**. They can preview allocations and check recovery options, but they cannot load data, save, quarantine or authorize. The server checks permissions on every request, so hiding the buttons is only a convenience. After every change the dashboard reloads and explains the result in a banner. If someone else changed the project after you loaded it, the banner reports a conflict and nothing changes.

## Workflow configuration for a company-managed project

SpecimenBudget does not configure Jira workflows. A Jira administrator attaches the validator by hand. The steps below create a **Destructive Test** work type with its own workflow, so that only destructive-test work items are checked.

Before you start:

- Use a company-managed project. The manifest does not set `projectTypes` for the validator, so Jira offers it only in company-managed projects, which is the Forge default. To check the project type, select **More actions** (•••) next to the project name.
- Load the demo dataset in this project first (see the [quick start](#dashboard-quick-start-with-the-demo-dataset)).
- Work item linking must be on, with Jira's standard **Blocks** link type, and the **Labels** field must be editable on Destructive Test and Task work items.
- The steps assume the statuses **To Do**, **In Progress** and **Done**. If your workflow uses other names, attach the validator to every transition into the status where destructive work starts and to every transition into a status in the Done category.

Menu names match Jira Cloud at the time of writing and may differ slightly on your site.

### 1. Create the Destructive Test work type

1. Select **Settings** (gear icon) > **Work items** > **Work type schemes**, and note the scheme that your project uses. The page lists the projects of each scheme.
2. Go to **Work types** > **Add work type**. Enter the name `Destructive Test`, keep it a standard work type, select the scheme from step 1 and select **Add**. Select the scheme even if your project uses the default work type scheme: since January 2026, Jira no longer adds new work types to the default scheme by itself.
3. In the project, open **Space settings** > **Work types** and check that **Destructive Test** is listed.

### 2. Copy the project's workflow

1. Open any work item in the project, select its status and choose **View workflow** to see the name of the workflow.
2. Go to **Settings** > **Work items** > **Workflows**, find that workflow and select **Copy**. Name the copy, for example `SpecimenBudget Destructive Test workflow`, and select **Copy**.

### 3. Add the Destruction Check to every transition into In Progress and Done

1. For the copy, select **More actions** (•••) > **Edit** to open the workflow editor.
2. Find every transition whose destination is **In Progress** or **Done**. That includes:
   - transitions from a specific status, such as To Do → In Progress, In Progress → Done and To Do → Done;
   - transitions from **Any status**, which exist when a status allows work items in any status to move to it;
   - reopening transitions, such as Done → In Progress.
3. For each of these transitions, select it, select **Add** (+) in the **Rules** panel, open the **Validate details** category, choose **SpecimenBudget Destruction Check** and select **Add**. The validator has no settings.
4. Select **Update workflow** to save.

A transition without the validator is not checked. Do not show a screen with **Labels** or **Linked work items** on these transitions either: the Destruction Check blocks every transition that changes labels or links, because the stored label could be about to be replaced.

### 4. Use the new workflow for Destructive Test only

Changing a workflow scheme that other projects share changes it for them too, so use a test project with its own scheme. Jira's default workflow scheme cannot be edited. If the project uses it, first copy it (**Settings** > **Work items** > **Workflow schemes** > **Copy**), then switch the project to the copy with **Switch scheme** on the project's **Workflows** page.

1. Next to the project name in the sidebar, select **More actions** (•••) > **Space settings** > **Workflows**.
2. Select **Add workflow** > **Add existing**, choose `SpecimenBudget Destructive Test workflow`, assign it to the **Destructive Test** work type only, and finish.
3. Select **Associate** to publish the change, then **Acknowledge**.

Keep every other work type, including the one used for requirements (**Task** in this guide), on its current workflow. If requirements used the new workflow, the check would block them from reaching Done, because a requirement has no blocking requirements of its own.

### 5. Check the setup

1. Create a **Destructive Test** work item, select its status and choose **View workflow**. It should show `SpecimenBudget Destructive Test workflow`.
2. Run scenario 1 of the [Destruction Check demonstration](#destruction-check-demonstration). If the work item moves to In Progress without a specimen label, the validator is missing from that transition or the work item uses another workflow.

Atlassian references: [Add a work type](https://support.atlassian.com/jira-cloud-administration/docs/add-edit-and-delete-an-issue-type/), [Copy or add a new workflow](https://support.atlassian.com/jira-cloud-administration/docs/add-and-delete-an-issue-workflow/), [Edit a workflow's rules](https://support.atlassian.com/jira-cloud-administration/docs/edit-an-issue-workflow/), [Configure workflow schemes](https://support.atlassian.com/jira-cloud-administration/docs/configure-workflow-schemes/), [Forge workflow validator module](https://developer.atlassian.com/platform/forge/manifest-reference/modules/jira-workflow-validator/), and the [announcement of the work type scheme change](https://community.developer.atlassian.com/t/announcing-project-fields-association-improvements-for-company-managed-projects/91653).

## Destruction Check demonstration

Before you start:

- The demo dataset is loaded in this project, and SP-001 is not quarantined yet. Run this section before the next one.
- Make every change by editing the work item, not on a transition screen.
- Create requirements as **Task** work items, or any work type that does not use the Destructive Test workflow.
- In the messages below, `<R1>` and `<R2>` stand for the Jira keys of R1 and R2.

Create these work items as the scenarios ask for them:

| Name | Work type | Summary | Label |
| --- | --- | --- | --- |
| D1 | Destructive Test | P5 destructive test on SP-001 | None at first |
| R1 | Task | B1 visual inspection on SP-001 | `specimen-SP-001` |
| R2 | Task | B1 visual inspection recorded on SP-005 | `specimen-SP-005` |

R2 stands for evidence that was recorded against the wrong specimen.

In each scenario, make the change and then try to move D1 to **In Progress**:

| # | Scenario | Change before the attempt | Expected result |
| --- | --- | --- | --- |
| 1 | Missing label | None. D1 has no labels. | Blocked: `Transition blocked: exactly one specimen label with a non-empty ID is required.` |
| 2 | Missing evidence | Add the label `specimen-SP-001` to D1. | Blocked: `Transition blocked: no blocking requirements are linked, so the destruction evidence is missing.` |
| 3 | Incomplete requirement | Create R1 and leave it in To Do. On D1, add the link **is blocked by** R1. | Blocked: `Transition blocked by blocking requirements (incomplete: <R1>).` |
| 4 | Mismatched specimen | Move R1 to Done. Create R2, move it to Done, and on D1 add the link **is blocked by** R2. | Blocked: `Transition blocked by blocking requirements (specimen does not match specimen-SP-001: <R2>).` |
| 5 | Successful validation | On D1, remove the link to R2. | Allowed. D1 moves to In Progress. |

Leave D1 in In Progress, because the next section uses it. The same checks run on every transition into Done.

### Message reference

| Message shown in Jira | Cause |
| --- | --- |
| `Transition blocked: exactly one specimen label with a non-empty ID is required.` | The work item has no `specimen-` label, more than one, or one with an empty ID. |
| `Transition blocked: specimen <ID> is not in this project's SpecimenBudget register.` | The label names a specimen that this project's data does not contain. IDs are compared exactly, including case. |
| `Transition blocked: specimen <ID> cannot be used for destructive testing (<reasons>).` | One or more of `quarantined`, `not available`, `protected reserve not authorized` and `no destructive testing capability`. |
| `Transition blocked: this project has no SpecimenBudget data, so the specimen cannot be checked.` | The demo dataset was not loaded in the work item's project. |
| `Transition blocked: no blocking requirements are linked, so the destruction evidence is missing.` | The work item has no **is blocked by** link. Other link types do not count. |
| `Transition blocked by blocking requirements (incomplete: <keys>; specimen does not match specimen-<ID>: <keys>).` | The listed requirements are not in a Done-category status, or do not carry exactly the work item's specimen label. Only the parts that apply are shown. |
| `Transition blocked by blocking requirements (from another project: <keys>).` | A blocking requirement belongs to another project. |
| `Transition blocked: labels and issue links cannot be changed during this transition. Save those changes first, then run the transition again.` | A transition screen changed the labels or links. |
| `Transition blocked: the destruction check could not read this work item.` | Jira did not return the work item to the transitioning user. |
| `Transition blocked: the destruction check could not read the linked requirements.` | Jira did not return a usable answer for one of the work item's blocking requirements. |
| `Transition blocked: the SpecimenBudget data for this project could not be read.` | The stored data could not be read or failed validation. |
| `Transition blocked: the destruction check could not be completed.` | An unexpected fault. The check failed closed. |

## Quarantine SP-001 and recover with protected reserve SP-004

This continues from the previous section. D1 is in In Progress with the label `specimen-SP-001` and a link to R1, which is Done. `<R1>` again stands for R1's Jira key.

1. **Quarantine SP-001.** On the dashboard, select **Quarantine…** in the SP-001 row of the **Specimen register**. The dialog explains that SP-001 will become quarantined and unavailable, that the saved allocation will be cleared, that the dashboard cannot lift a quarantine, and that no evidence moves to another specimen. Select **Quarantine SP-001**. The banner confirms the quarantine and names the new data version.
2. **The Destruction Check sees the quarantine.** In Jira, try to move D1 to Done. It is blocked with `Transition blocked: specimen SP-001 cannot be used for destructive testing (quarantined; not available).` The specimen check runs before the evidence check, so the completed R1 does not help.
3. **No complete allocation exists.** On the dashboard, select **Preview allocation**. It reports `No complete allocation is possible: no specimen can currently run GROUP-B – Group B (P5).` and then loads the recovery options by itself. Both requests are read-only.
4. **Read the recovery option.** **Recovery options** explains why no specimen can run GROUP-B: SP-001 is not available and is quarantined, SP-002, SP-003 and SP-005 lack the Destructive testing capability, and SP-004 is a protected reserve that has not been authorized. The only option is SP-004 for GROUP-B, which must run B1 (Visual inspection) and then P5 (Destructive testing, prerequisite B1) from scratch. The section also states that nothing is authorized automatically.
5. **An unauthorized reserve is blocked.** In Jira, create D2, a Destructive Test work item with the summary "P5 destructive test on SP-004" and the label `specimen-SP-004`. Add the link **is blocked by** R1, then try to move D2 to In Progress. It is blocked with `Transition blocked: specimen SP-004 cannot be used for destructive testing (protected reserve not authorized).`
6. **Authorize SP-004.** On the dashboard, select **Authorize SP-004…** on the recovery option. The dialog repeats the steps SP-004 must run and says that authorizing saves no allocation. Select **Authorize SP-004**. The banner lists the steps again and asks you to preview and save a new allocation.
7. **Evidence does not transfer.** Try to move D2 to In Progress again. It is still blocked, now with `Transition blocked by blocking requirements (specimen does not match specimen-SP-004: <R1>).` R1 is evidence for SP-001, and the authorization is not evidence.
8. **Evidence for the same specimen passes.** Create R3, a Task with the summary "B1 visual inspection on SP-004" and the label `specimen-SP-004`, and move it to Done. On D2, remove the link to R1 and add the link **is blocked by** R3. Move D2 to In Progress. The transition is allowed.
9. **Save the recovered allocation.** On the dashboard, select **Preview allocation**. It now shows GROUP-A → SP-002, GROUP-B → SP-004 (marked as a protected reserve), GROUP-C → SP-003 and GROUP-D → SP-005, with `Protected reserves used: 1` and the validator result **Passed**. Select **Save allocation**.

Step 8 does not depend on step 9, because the Destruction Check never reads the saved allocation. D1 stays blocked, because SP-001 remains quarantined.

The dashboard has no reset, and a quarantine cannot be lifted. To run the demonstration again from the start, load the demo dataset in another company-managed project that uses the same work type scheme and workflow scheme.

## Rovo agent

To open the agent, select **Chat** in Jira's top navigation bar, select **Agents**, search for **SpecimenBudget Agent** and select it. The site must have Rovo. See [Browse Rovo agents](https://support.atlassian.com/rovo/docs/browse-agents/).

The agent offers these conversation starters:

- Summarize the SpecimenBudget status of this project
- Which specimens are quarantined or held as protected reserves?
- Is a complete allocation feasible, and what are the recovery options?

"This project" works when Jira passes the current project to the agent. Otherwise include the project key. Without one, the agent asks for it.

Example prompts, with `ABC` standing for your project key:

- "Summarize the SpecimenBudget status of project ABC."
- "Which specimens in ABC are quarantined or held as protected reserves, and is any reserve authorized?"
- "Is a complete allocation feasible for ABC? If not, which test group has no eligible specimen, and why?"
- "Which steps would SP-004 have to run for GROUP-B, and in which order?"
- "Which allocation is saved for ABC, which data version is it based on, and does it match the current preview?"
- "Can SP-004 be used for destructive testing now?" The agent should explain that neither an allocation nor a reserve authorization authorizes destructive testing, and that the Destruction Check in the workflow decides.
- "Quarantine SP-002 in ABC." The agent should explain that it is read-only and that a project administrator can do this on the SpecimenBudget project page.

Read-only limitations:

- The agent cannot quarantine specimens, authorize reserves, save allocations or change any data. Its only action is a GET, and the repository it works through refuses every write.
- It uses the calling user's Jira permissions and needs Browse Projects. Jira answers "not found" both for missing projects and for projects the user cannot see, so the agent cannot tell these cases apart.
- It does not read Jira work items, labels, links or Destruction Check results, so it cannot say whether a particular transition will pass.
- If a project key in your question names a different project from the one you are viewing, the action refuses instead of mixing the two.
- For an `invalid-input` or `validation-failed` result, the action passes on only a fixed message and allowlisted error codes. Other faults return a generic error.
- The facts come from the action, but Rovo writes the wording, which can vary between runs. Check decisions on the dashboard.

## Local development, build and testing

### Prerequisites

- Node.js 22 or 24 with npm. The app's Forge runtime is Node.js 24.
- For deployment only: the Forge CLI and an Atlassian account with a development site.

### Install, test and build

```bash
git clone https://github.com/HashirABD/SpecimenBudget.git
cd SpecimenBudget
npm ci
npm test
npm run build
```

- `npm ci` installs the exact dependency versions from `package-lock.json`.
- `npm test` runs the Node.js built-in test runner over the test files listed in `package.json`. It needs no Jira site, Forge login or network access, and it should report 368 passing tests in 40 suites.
- `npm run build` bundles the dashboard into `static/dashboard/build` with esbuild. It refuses an `index.html` with inline scripts, inline styles, inline event handlers or external URLs, and it checks that the output holds exactly `index.html`, `main.js` and `styles.css`. The build folder is gitignored, so run the build before every deployment.

### Deploy your own copy

The `app.id` in `manifest.yml` belongs to the submitted app. To deploy a copy under your own Atlassian account, register it first:

```bash
npm install -g @forge/cli
forge login
forge register
npm run build
forge lint
forge deploy -e development
forge install -e development
```

`forge register` gives your copy its own app ID in `manifest.yml`. `forge install` asks for your site and the Atlassian app, where you choose Jira. Read the logs with `forge logs -e development`. Log lines are tagged `SB_DASHBOARD`, `SB_DESTRUCTION_CHECK` or `SB_ROVO`.

### Repository layout

```text
manifest.yml                       Forge modules, scopes and storage entity
scripts/build-dashboard.js         Dashboard build with esbuild and CSP checks
src/destructionCheck.js            Destruction Check workflow validator
src/domain/                        Domain model, dataset rules, allocation engine,
                                   independent validator and demo dataset
src/services/                      Specimen Register and Specimen Recovery services
src/storage/                       Project repository, Forge storage adapter and
                                   in-memory store for tests
src/dashboard/                     Dashboard resolver, permission gate and
                                   Jira permission checker
src/rovo/                          Read-only Rovo status action
src/testing/hostedStorageProbe.js  Development-only storage probe. manifest.yml does
                                   not reference it, so no deployed module runs it.
static/dashboard/src/              Dashboard Custom UI: HTML, CSS, views and
                                   DOM-free presentation helpers
```

Tests sit next to the code they cover (`*.test.js` and `*.test.mjs`).

## Permissions, data storage and security

### Permissions

| Scope | Used for |
| --- | --- |
| `read:jira-work` | Reading the work item and its blocking requirements, looking up projects for the Rovo action, and checking the user's project permissions through `/rest/api/3/mypermissions`. Jira also needs this scope to include `modifiedFields` in validator events. |
| `storage:app` | Storing each project's SpecimenBudget record in Forge hosted storage. |

The app has no Jira write scope and declares no external network access. Every Jira REST call runs as the current user through `asUser()`, so Jira applies that user's permissions.

The dashboard and the Rovo action check the caller's project permissions with a fresh Jira request on every call and cache nothing:

| Jira project permission | Allows |
| --- | --- |
| Browse Projects | Viewing the dashboard, previewing allocations, checking recovery options and asking the Rovo agent |
| Administer Projects, together with Browse Projects | Loading the demo dataset, saving an allocation, quarantining a specimen and authorizing a protected reserve |

When Forge reports an account type, the dashboard accepts only licensed Jira users.

### Data storage

- Data lives in the Forge Custom Entity Store, entity `specimenbudget-state`, with one record per Jira project under the key `project:<project ID>`.
- A record holds `schemaVersion`, a data `version`, the `projectId`, the `dataset` (specimens, capabilities, test groups and requirements) and the `allocationPlan` (either none, or the saved assignments with the data version they were based on).
- A record contains no Jira user data, such as account IDs, and no work item content.
- Data stays in the Forge storage of the installation. It is not shared between sites or between Forge environments.
- The repository validates each record, including a saved allocation against its dataset, on every read and before every write. A malformed record is refused with a generic message and logged by error name and code only.
- Updates are conditional on the stored version, and loading the demo dataset never overwrites an existing record. A quarantine or a reserve authorization clears the saved allocation in the same write.

### Security considerations

- **Trusted project identity.** Each entry point takes the project from a trusted source (see the table in [Architecture](#architecture)).
- **Untrusted browser input.** Each dashboard function accepts only an allowlist of payload keys, and any other key, including `projectId`, is refused. A save sends only `basedOnVersion`. The server regenerates and validates the plan again, so a plan from the browser is never stored.
- **Untrusted Rovo input.** Action inputs come from a language model and are treated as untrusted. A project key must match a strict format before it is used in a URL. Jira resolves it as the user, and it cannot override the project being viewed.
- **Server-side confirmation.** Quarantine and reserve authorization require `confirmed: true` on the server, in addition to the dialog in the browser.
- **Fail closed.** A failed permission check, a storage error or an unusable Jira answer ends the request without project data, or blocks the transition.
- **Minimal logs.** Server log lines contain only a tag, a stage or function key, an error name, a code and an HTTP status. Error messages, payloads, issue keys, labels, specimen IDs and account IDs are never logged.
- **Dashboard rendering.** The dashboard adds text only as DOM text nodes and never uses `innerHTML`. It loads only its own bundled files, and the build rejects inline scripts and styles, so the page works under Forge's default Content Security Policy.
- **Dependencies.** In December 2026, `npm audit --omit=dev` reported no known vulnerabilities in the runtime dependencies. The full `npm audit` reported five high-severity findings, all associated with one ProseMirror advisory ([GHSA-c8x8-7fp4-3x9w](https://github.com/advisories/GHSA-c8x8-7fp4-3x9w), an XSS issue in `prosemirror-view` paste handling) that reaches the project through the development dependency `@forge/bridge` and its `@atlaskit/adf-schema` dependency. npm's only suggested fix downgrades `@forge/bridge` to 5.8.0, a breaking change, so these findings remain under review.

## Limitations

- **Jira evidence is a proxy.** The Destruction Check trusts labels, **Blocks** links and Done-category statuses. It cannot confirm that a requirement describes the right test step, that the test was performed, or that its results were acceptable. Anyone allowed to edit labels, links or statuses in the project can create or change this evidence, so restrict those permissions to match your quality process.
- **Not a certified safety interlock.** SpecimenBudget has not been certified against any safety or quality standard, and it does not control test equipment.
- **Allocations and reserve authorizations do not approve destruction.** They only decide which specimen may be used. See [What each decision means](#what-each-decision-means).
- **Manual workflow setup.** SpecimenBudget does not create work types, workflows or schemes, and it does not attach the validator. A transition without the validator is not checked, and a Jira administrator can remove the validator at any time.
- **Company-managed projects only** for the Destruction Check.
- **Demo data only.** There is no editor for specimens, capabilities, test groups or requirements, and no reset. A quarantine cannot be lifted, and an authorization can only be withdrawn by quarantining the reserve. The requirement statuses in the dataset are not connected to Jira work items and stay pending.
- **Model limits.** At most 8 specimens and 8 test groups, exactly one requirement and one specimen per test group, exact revision matching, and the destructive step last in its group.
- **One reserve at a time.** Recovery simulates releasing a single reserve. If two reserves would be needed, it reports `no-single-reserve-solution`.
- **Rovo agent.** It is read-only, cannot see Jira work items or Destruction Check results, and its wording can vary. The site needs Rovo.
- **Changes during a transition.** The label and link check depends on Jira sending `modifiedFields`, which requires the `read:jira-work` scope to stay granted.
- **Accessibility.** The dashboard has keyboard focus management, screen reader announcements and native confirmation dialogs, but no independent accessibility audit.

## License and developer

SpecimenBudget is released under the [MIT License](LICENSE). Copyright (c) 2026 Hashir Abdullah.

Developed by Hashir Abdullah for Atlassian Codegeist 2026.
