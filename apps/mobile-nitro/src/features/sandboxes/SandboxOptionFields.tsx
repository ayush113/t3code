import type { SandboxDriverOption } from "@t3tools/contracts";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ChoiceRow } from "../settings/controls.tsx";

/**
 * The options a sandbox driver declares, drawn as data: a select lists its choices, a text option
 * is a field. An unset option shows its default as chosen.
 */
export function SandboxOptionFields(props: {
  readonly options: ReadonlyArray<SandboxDriverOption>;
  readonly values: Readonly<Record<string, string>>;
  readonly onChange: (id: string, value: string) => void;
  readonly disabled?: boolean;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 20 }}>
      {props.options.map((option) => {
        const value = props.values[option.id] ?? option.default ?? "";
        const choices = option.control === "select" ? (option.choices ?? []) : [];
        if (choices.length > 0) {
          return (
            <GroupedSection
              key={option.id}
              title={option.label}
              {...(option.description === undefined ? {} : { footer: option.description })}
            >
              {choices.map((choice) => (
                <ChoiceRow
                  key={choice.value}
                  title={choice.label}
                  {...(choice.description === undefined ? {} : { description: choice.description })}
                  selected={value === choice.value}
                  {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
                  onPress={() => props.onChange(option.id, choice.value)}
                />
              ))}
            </GroupedSection>
          );
        }
        // A select the provider has no choices for yet takes typed text, like a text option.
        return (
          <GroupedSection
            key={option.id}
            title={option.label}
            {...(option.description === undefined ? {} : { footer: option.description })}
          >
            <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 6, paddingBottom: 6 }}>
              {props.disabled === true ? (
                <Text fontSize={17} color={theme.secondary} layout={{ height: 44 }}>
                  {props.values[option.id] ?? option.default ?? ""}
                </Text>
              ) : (
                <TextInput
                  defaultValue={props.values[option.id] ?? ""}
                  placeholder={option.default ?? ""}
                  onTextChanged={(change) => props.onChange(option.id, change.text)}
                  layout={{ height: 44 }}
                />
              )}
            </View>
          </GroupedSection>
        );
      })}
    </View>
  );
}
