# mapping.UnmarshalJsonReader doesn`t work like json.Unmarshal

```
func TestUnmarshalJsonReader(t *testing.T) {
type (
	MyInt      int
	MyTxt      string
	MyTxtArray []string

	Req struct {
		MyInt      MyInt      `json:"my_int"` // int.. ok
		MyTxtArray MyTxtArray `json:"my_txt_array"`
		MyTxt      MyTxt      `json:"my_txt"` // but string is not assignable
		Int        int        `json:"int"`
		Txt        string     `json:"txt"`
		Min        uint64     `json:"min"` // -1 gives 18446744073709551615, but json.Unmarshal returns an error
	}
)
	body := `
{
  "my_int": 100,
  "my_txt_array": [
    "a",
    "b"
  ],
  "my_txt": "my_txt",
  "int": 200,
  "txt": "txt",
  "min": -1
}`
var req Req
if err := mapping.UnmarshalJsonReader(strings.NewReader(body), &req); err != nil {
	fmt.Println(err.Error())
	return
}
fmt.Println(req)
}
```
httpx.ParseJsonBody use mapping.UnmarshalJsonReader i got 2 problems

1. when use the custom string type i got panic `value of type string is not assignable to type` but custom int type works fine
2. when use uint64 given the negative number like -1 i got the value = 18446744073709551615. json.Unmarshal doesn`t wrap around: it returns an error for a negative number in an unsigned field.

Expected: `UnmarshalJsonReader` behaves like `json.Unmarshal` for both. A custom string type is filled from a JSON string, and a negative number into an unsigned field returns an error instead of a wrapped value.
