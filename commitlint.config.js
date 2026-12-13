export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "scope-enum": [2, "always", ["dsp", "protocol", "sdk", "server", "ci", "repo", "deps"]],
  },
};
