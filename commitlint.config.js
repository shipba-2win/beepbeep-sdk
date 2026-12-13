export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "scope-enum": [2, "always", ["dsp", "protocol", "sdk", "ci", "repo", "deps"]],
  },
};
