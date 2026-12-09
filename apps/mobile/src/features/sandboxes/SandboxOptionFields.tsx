import type { SandboxDriverOption } from "@t3tools/contracts";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ConnectionFormField } from "../connection/ConnectionFormField";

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
  return (
    <View className="gap-5">
      {props.options.map((option) => {
        const value = props.values[option.id] ?? option.default ?? "";
        if (option.control === "select" && (option.choices?.length ?? 0) > 0) {
          return (
            <ListSection
              key={option.id}
              title={option.label}
              {...(option.description ? { footer: option.description } : {})}
            >
              {option.choices!.map((choice, index) => (
                <ListChoiceRow
                  key={choice.value}
                  label={choice.label}
                  {...(choice.description ? { description: choice.description } : {})}
                  selected={value === choice.value}
                  separated={index > 0}
                  disabled={props.disabled}
                  onPress={() => props.onChange(option.id, choice.value)}
                />
              ))}
            </ListSection>
          );
        }
        // A select the provider has no choices for yet takes typed text, like a text option.
        return (
          <View key={option.id} className="gap-1.5">
            <ConnectionFormField
              label={option.label}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={option.default ?? ""}
              editable={!props.disabled}
              value={props.values[option.id] ?? ""}
              onChangeText={(text) => props.onChange(option.id, text)}
            />
            {option.description ? (
              <AppText className="px-1 text-xs text-foreground-muted">{option.description}</AppText>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
