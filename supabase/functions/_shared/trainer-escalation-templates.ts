// Exact user-approved Heltar copy. Configuration and runtime share these
// definitions; routing still comes only from escalation owner configuration.
export const TRAINER_ESCALATION_TEMPLATES = {
  TRAINER_COVERAGE_ESCALATION_L1: {
    name: "trainer_coverage_escalation_l1",
    language: "en",
    content: `Hi {{1}}, a trainer coverage case has been escalated to L1 and requires your attention.
Learner: {{2}}
Class: {{3}} at {{4}}
Previous trainer: {{5}}
Reason: {{6}}
Please review and take the required action in the Lane admin system. Thank you.`,
  },
  TRAINER_COVERAGE_ESCALATION_L2: {
    name: "trainer_coverage_escalation_l2",
    language: "en",
    content: `Hi {{1}}, a trainer coverage case has been escalated to L2 and requires your attention.
Learner: {{2}}
Class: {{3}} at {{4}}
Previous trainer: {{5}}
Reason: {{6}}
The case has remained unresolved within the L1 escalation window. Please review and take the required action in the Lane admin system. Thank you.`,
  },
  TRAINER_COVERAGE_ESCALATION_L3: {
    name: "trainer_coverage_escalation_l3",
    language: "en",
    content: `Hi {{1}}, a trainer coverage case has been escalated to L3 and requires your attention.
Learner: {{2}}
Class: {{3}} at {{4}}
Previous trainer: {{5}}
Reason: {{6}}
The case has remained unresolved through the previous escalation levels. Please review and take the required action in the Lane admin system. Thank you.`,
  },
} as const;
