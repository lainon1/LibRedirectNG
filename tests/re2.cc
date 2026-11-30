#include <iostream>
#include <string>
#include <re2/re2.h>

int main() {
  std::string pattern;
  if (!std::getline(std::cin, pattern) || pattern.empty()) return 2;

  RE2::Options options;
  options.set_encoding(RE2::Options::EncodingLatin1);
  options.set_case_sensitive(true);
  options.set_never_capture(pattern.front() == '0');
  options.set_log_errors(false);
  options.set_max_mem(2 << 10);

  const RE2 expression(pattern.substr(1), options);
  return expression.ok() ? 0 : 1;
}
